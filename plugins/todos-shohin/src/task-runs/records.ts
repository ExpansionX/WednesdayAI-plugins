import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isRecord, type FailPart } from "./starts-client.ts";

const KEEP_RESEARCH_MS = 7 * 24 * 60 * 60_000;
const KEEP_RECORDS = 1000;

/** One line per part of a run. It never holds task, file, memory or report text. */
export type PartRecord = {
  at: string;
  startId: string;
  agentId: string;
  part: FailPart;
  /** What the start was for; new work counts towards `maxPerDay`. */
  reason: string;
  ended: string;
  ms: number;
  tools: Record<string, number>;
  /** Tells whether two runs were given the same thing, without keeping it. */
  input: string;
};

export type WebPage = { url: string; title: string; text: string; readAt: string };

/** What the sealed helper found. It holds only public pages and answers to approved questions. */
export type Research = {
  approvalId: string;
  /** Follow-on work keeps this date, so the 7 days never start again. */
  foundAt: string;
  questions: string[];
  answer: string;
  pages: WebPage[];
};

export function fingerprint(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

const NEW_WORK = new Set(["started", "edited", "sent-back"]);

function sameDay(at: string, now: Date): boolean {
  return new Date(at).toDateString() === now.toDateString();
}

function isResearch(value: unknown): value is Research {
  return (
    isRecord(value) &&
    typeof value.approvalId === "string" &&
    typeof value.foundAt === "string" &&
    typeof value.answer === "string" &&
    Array.isArray(value.questions) &&
    Array.isArray(value.pages)
  );
}

export type RunRecords = ReturnType<typeof createRunRecords>;

export function createRunRecords(stateDir: string) {
  const dir = join(stateDir, "todos-shohin", "task-runs");
  const recordFile = join(dir, "runs.jsonl");
  const researchFile = (startId: string) => join(dir, `research-${startId}.json`);

  async function readAll(): Promise<PartRecord[]> {
    const text = await readFile(recordFile, "utf8").catch(() => "");
    return text.split("\n").flatMap((line) => {
      try {
        return line ? [JSON.parse(line) as PartRecord] : [];
      } catch {
        return [];
      }
    });
  }

  return {
    async add(record: PartRecord): Promise<void> {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const kept = [...(await readAll()), record].slice(-KEEP_RECORDS);
      await writeFile(recordFile, kept.map((entry) => `${JSON.stringify(entry)}\n`).join(""), {
        mode: 0o600,
      });
    },
    async newWorkToday(agentId: string, now = new Date()): Promise<number> {
      const starts = (await readAll()).filter(
        (entry) =>
          entry.agentId === agentId && NEW_WORK.has(entry.reason) && sameDay(entry.at, now),
      );
      return new Set(starts.map((entry) => entry.startId)).size;
    },
    async saveResearch(startId: string, research: Research): Promise<void> {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const found = new Date(research.foundAt);
      await writeFile(researchFile(startId), JSON.stringify(research), { mode: 0o600 });
      await utimes(researchFile(startId), found, found);
    },
    async loadResearch(startId: string): Promise<Research | undefined> {
      try {
        const found: unknown = JSON.parse(await readFile(researchFile(startId), "utf8"));
        return isResearch(found) ? found : undefined;
      } catch {
        return undefined;
      }
    },
    async dropOldResearch(now = Date.now()): Promise<void> {
      for (const name of await readdir(dir).catch(() => [])) {
        const path = join(dir, name);
        if (!name.startsWith("research-")) {
          continue;
        }
        const info = await stat(path).catch(() => undefined);
        if (info && now - info.mtimeMs > KEEP_RESEARCH_MS) {
          await rm(path, { force: true });
        }
      }
    },
  };
}
