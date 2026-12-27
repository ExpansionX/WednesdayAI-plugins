// PDFs and web pages break lines, split words with a hyphen and use typographic quotes. Everything
// else has to match: a comma, a minus sign or two missing letters can turn a sentence around.

type Squeezed = {
  text: string;
  /** Where each character of `text` came from. */
  at: number[];
};

const SAME: Record<string, string> = {
  "‘": "'",
  "’": "'",
  "“": '"',
  "”": '"',
  "‐": "-",
  "‑": "-",
  "–": "-",
  "—": "-",
  "−": "-",
};

function squeeze(source: string): Squeezed {
  const at: number[] = [];
  let text = "";
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (/[\s\u00ad\u200b]/.test(char)) {
      // "500 2" is an amount and a footnote, not 5002.
      if (/\d$/.test(text) && /^\s+\d/.test(source.slice(index, index + 40))) {
        text += " ";
        at.push(index);
        index += /^\s+/.exec(source.slice(index))![0].length - 1;
      }
      continue;
    }
    for (const plain of (SAME[char] ?? char).toLowerCase()) {
      text += plain;
      at.push(index);
    }
  }
  return { text, at };
}

/** Whether the match stands on its own: not a piece of a longer word, or of a longer number. */
function standsAlone(source: string, first: number, last: number): boolean {
  const before = source.slice(Math.max(0, first - 40), first);
  const after = source.slice(last + 1, last + 41);
  if (/[\p{L}\p{N}]$/u.test(before) || /^[\p{L}\p{N}]/u.test(after)) {
    return false;
  }
  // "non-refundable" and "un-\nable" must not count as "refundable" and "able".
  if (/\p{L}[-‐‑\u00ad]\s*$/u.test(before) || /^[-‐‑\u00ad]\s*\p{L}/u.test(after)) {
    return false;
  }
  if (/\d/.test(source[first]) && /(?:[-–−]\s*|[+.,\p{Sc}])$/u.test(before)) {
    return false;
  }
  return !(/\d/.test(source[last]) && /^(?:\s*%|[.,]\d)/.test(after));
}

function contains(source: string, quote: string): boolean {
  const page = squeeze(source);
  for (let from = page.text.indexOf(quote); from >= 0; from = page.text.indexOf(quote, from + 1)) {
    if (standsAlone(source, page.at[from], page.at[from + quote.length - 1])) {
      return true;
    }
  }
  return false;
}

const MIN_QUOTE_CHARS = 8;

/** Whether the words of `quote` are in `source` as one passage, exactly as written. */
export function hasQuote(source: string, quote: string): boolean {
  // Quote marks around it and the full stop after it are the writer's, not the page's.
  const plain = quote
    .normalize("NFKC")
    .trim()
    .replace(/^["'“”‘’\s]+|["'“”‘’\s.,;:]+$/gu, "");
  const wanted = squeeze(plain).text;
  if (wanted.length < MIN_QUOTE_CHARS) {
    return false;
  }
  const page = source.normalize("NFKC");
  return (
    contains(page, wanted) ||
    // A word split over two lines: "insur-\nance".
    contains(page.replace(/(\p{L})[-‐]\s+(?=\p{Ll})/gu, "$1"), wanted)
  );
}

/**
 * The words of a page without Markdown marks and link targets, which no reader sees. Pages can be
 * hostile, so every pattern here has a bound: an open-ended one could keep the gateway busy.
 */
export function withoutMarkdown(text: string): string {
  return text
    .replace(/!\[[^\][\n]{0,500}\]\([^)\n]{0,2000}\)/g, "")
    .replace(/\[([^\][\n]{0,500})\]\([^)\n]{0,2000}\)/g, "$1")
    .replace(/^[ \t]{0,20}(?:#{1,6}|[-*+>])[ \t]+/gm, "")
    .replace(/\*+|`+|(?<![\p{L}\p{N}])_+|_+(?![\p{L}\p{N}])/gu, "");
}

/** A web address in running text. Only an opened page, in `sources`, may carry one. */
export function hasAddress(text: string): boolean {
  return (
    /[a-z0-9]:\/\/|\bhttps?:|\bwww\./i.test(text) ||
    /[\p{L}\p{N}]\.\p{L}{2,63}(?::\d|[/?#]\S)/u.test(text) ||
    /\b\d{1,3}(?:\.\d{1,3}){3}(?::\d|[/?#]\S)/.test(text)
  );
}
