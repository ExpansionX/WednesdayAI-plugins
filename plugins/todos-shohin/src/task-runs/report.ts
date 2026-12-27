import type { OpenedFiles } from "./files.ts";
import { hasAddress, quoteFinder, withoutMarkdown } from "./quotes.ts";
import type { Research } from "./records.ts";
import { isRecord } from "./starts-client.ts";

// Turns the agent's draft into Shohin's report. What the draft claims about its own sources is never
// taken over: this file decides which page a quote is on and which web pages were really opened.

export type ReportContext = {
  files: OpenedFiles;
  research?: Research;
  /** Set when a part of the work is missing, so the report always says so. */
  incomplete?: { part: string; message: string };
};

export type ReportResult = {
  report: Record<string, unknown>;
  /** The report can't be sent like this. */
  mustFix: string[];
  /** Sources that could not be confirmed. They can be sent, marked as not confirmed. */
  unconfirmed: string[];
};

type ReportSource = {
  id: string;
  kind: "file" | "web";
  title: string;
  fileId?: string;
  page?: number;
  clause?: string;
  quote?: string;
  url?: string;
  confirmed: boolean;
  readAt: string;
};

const TEXT = 500;
const LONG = 2000;
const QUOTE = 1000;
const MAX_BYTES = 200 * 1024;
/** Looking up quotes never holds the gateway longer than this. Ordinary reports take far less. */
const CHECK_MS = 1000;

const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** Compares addresses without the part after `#`, which never reaches a web server. */
function pageKey(url: unknown): string | undefined {
  if (typeof url !== "string" || !URL.canParse(url)) {
    return undefined;
  }
  const parsed = new URL(url);
  parsed.hash = "";
  return parsed.protocol === "https:" ? parsed.href : undefined;
}

export function buildReport(draft: unknown, context: ReportContext): ReportResult {
  const input = isRecord(draft) ? draft : {};
  const mustFix: string[] = [];
  const unconfirmed: string[] = [];
  const deadline = performance.now() + CHECK_MS;
  const inTime = () => performance.now() < deadline;

  const text = (value: unknown, where: string, max: number, required = true) => {
    const found = typeof value === "string" ? value.trim() : "";
    if (!found && required) {
      mustFix.push(`${where} is missing`);
    }
    if (found.length > max) {
      mustFix.push(`${where} has ${found.length} characters; the most is ${max}`);
    }
    if (found.length <= max && hasAddress(found)) {
      // A trick in a file or page could put a link here, with something private in it.
      mustFix.push(`${where} has a web address in it; leave it out`);
    }
    return found;
  };
  const many = (value: unknown, where: string, max: number) => {
    const found = list(value);
    if (found.length > max) {
      mustFix.push(`${where} has ${found.length} entries; the most is ${max}`);
    }
    return found.slice(0, max);
  };

  const sources = many(input.sources, "sources", 60).flatMap((entry, index): ReportSource[] => {
    const raw = isRecord(entry) ? entry : {};
    const id = text(raw.id, `sources[${index}].id`, 40);
    // Too long is already in `mustFix`; the cut only keeps the look-up quick.
    const quote = text(raw.quote, `source ${id} quote`, QUOTE, false).slice(0, QUOTE);
    const clause = text(raw.clause, `source ${id} clause`, TEXT, false);
    const shared = { id, ...(quote ? { quote } : {}), ...(clause ? { clause } : {}) };

    if (typeof raw.file === "string") {
      const file = context.files.files.find((candidate) => candidate.ref === raw.file);
      if (!file) {
        mustFix.push(`source ${id} names a file that isn't on this task: ${raw.file.slice(0, 40)}`);
        return [];
      }
      const page = file.pages.find((candidate) => candidate.page === raw.page);
      const isOn = quoteFinder(quote);
      const confirmed = Boolean(page && inTime() && isOn(page));
      if (!confirmed) {
        const elsewhere = quote && file.pages.find((other) => inTime() && isOn(other));
        unconfirmed.push(
          !quote
            ? `source ${id} has no quote`
            : elsewhere
              ? `source ${id}: the quote is on page ${elsewhere.page}, not page ${String(raw.page)}`
              : `source ${id}: these words are not in ${file.ref} as written`,
        );
      }
      return [
        {
          ...shared,
          kind: "file",
          title: file.name,
          fileId: file.fileId,
          ...(page ? { page: page.page } : {}),
          confirmed,
          readAt: file.readAt,
        },
      ];
    }

    const wanted = pageKey(raw.url);
    const page =
      wanted && context.research?.pages.find((candidate) => pageKey(candidate.url) === wanted);
    if (!page) {
      // An address nobody opened may be made up, or put there by a page. It never gets sent.
      mustFix.push(`source ${id} is not a file on this task or a web page that was opened`);
      return [];
    }
    const confirmed = Boolean(quote && inTime() && quoteFinder(withoutMarkdown(quote))(page));
    if (!confirmed) {
      unconfirmed.push(
        quote ? `source ${id}: these words are not on that page` : `source ${id} has no quote`,
      );
    }
    return [
      {
        ...shared,
        kind: "web",
        title:
          page.title && !hasAddress(page.title)
            ? page.title.slice(0, TEXT)
            : new URL(page.url).hostname,
        url: page.url,
        confirmed,
        readAt: page.readAt,
      },
    ];
  });

  const known = new Set(sources.map((source) => source.id));
  if (known.size !== sources.length) {
    mustFix.push("two sources have the same id");
  }
  const sourceIds = (value: unknown, where: string) => {
    const ids = many(value, `${where} sourceIds`, 20).filter((id) => typeof id === "string");
    for (const id of ids.filter((candidate) => !known.has(candidate))) {
      mustFix.push(`${where} names a source that isn't in sources: ${id.slice(0, 40)}`);
    }
    return ids.filter((id) => known.has(id));
  };
  const points = (value: unknown, where: string, max = 20) =>
    many(value, where, max).map((entry, index) => {
      const raw = isRecord(entry) ? entry : { text: entry };
      const at = `${where}[${index}]`;
      return { text: text(raw.text, at, TEXT), sourceIds: sourceIds(raw.sourceIds, at) };
    });
  const lines = (value: unknown, where: string) =>
    many(value, where, 20).map((entry, index) => text(entry, `${where}[${index}]`, TEXT));

  const recommendation = isRecord(input.recommendation) ? input.recommendation : undefined;
  const notRead = [
    ...context.files.notRead,
    ...lines(input.notChecked, "notChecked").filter(Boolean),
  ].map((line) => line.slice(0, TEXT));

  const report: Record<string, unknown> = {
    summary: text(input.summary, "summary", LONG),
    ...(recommendation
      ? {
          recommendation: {
            option: text(recommendation.option, "recommendation.option", TEXT),
            why: text(recommendation.why, "recommendation.why", LONG),
            sourceIds: sourceIds(recommendation.sourceIds, "recommendation"),
          },
        }
      : {}),
    options: many(input.options, "options", 6).map((entry, index) => {
      const raw = isRecord(entry) ? entry : {};
      const at = `options[${index}]`;
      return {
        name: text(raw.name, `${at}.name`, TEXT),
        facts: many(raw.facts, `${at}.facts`, 20).map((fact, number) => {
          const value = isRecord(fact) ? fact : {};
          const where = `${at}.facts[${number}]`;
          return {
            label: text(value.label, `${where}.label`, TEXT),
            value: text(value.value, `${where}.value`, TEXT),
            sourceIds: sourceIds(value.sourceIds, where),
          };
        }),
        pros: points(raw.pros, `${at}.pros`),
        cons: points(raw.cons, `${at}.cons`),
        watchOuts: points(raw.watchOuts, `${at}.watchOuts`),
      };
    }),
    findings: points(input.findings, "findings", 40),
    sources,
    unconfirmed: lines(input.unconfirmed, "unconfirmed").filter(Boolean),
    notChecked:
      notRead.length > 20
        ? [...notRead.slice(0, 19), `and ${notRead.length - 19} more things`]
        : notRead,
    helpers: context.research
      ? [
          {
            name: "Web research",
            did: `Looked up ${context.research.questions.length} approved ${
              context.research.questions.length === 1 ? "question" : "questions"
            } and opened ${context.research.pages.length} web ${
              context.research.pages.length === 1 ? "page" : "pages"
            }`,
          },
        ]
      : [],
    ...(context.incomplete ? { incomplete: context.incomplete } : {}),
  };
  if (Buffer.byteLength(JSON.stringify(report)) > MAX_BYTES) {
    mustFix.push("the report is longer than 200 KB; shorten it");
  }
  return { report, mustFix, unconfirmed };
}
