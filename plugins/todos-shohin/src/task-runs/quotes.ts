// All of this runs on the gateway's own thread, on text a stranger may have written. So a page is
// prepared once, and every step takes time in proportion to the length of the text.
//
// PDFs and web pages break lines, split words with a hyphen and use typographic quotes. Everything
// else has to match: a comma, a minus sign or two missing letters can turn a sentence around.

/** What is kept of one page, and what one answer of `task_read_file` holds. */
export const PAGE_CHARS = 60_000;

type Squeezed = {
  source: string;
  text: string;
  /** Where each character of `text` came from. */
  at: Uint32Array;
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
  let afterDigit = false;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (/[\s\u00ad\u200b]/.test(char)) {
      // "500 2" is an amount and a footnote, not 5002.
      if (afterDigit && /^\s+\d/.test(source.slice(index, index + 40))) {
        text += " ";
        afterDigit = false;
        at.push(index);
        index += /^\s+/.exec(source.slice(index))![0].length - 1;
      }
      continue;
    }
    for (const plain of (SAME[char] ?? char).toLowerCase()) {
      text += plain;
      at.push(index);
    }
    afterDigit = char >= "0" && char <= "9";
  }
  return { source, text, at: Uint32Array.from(at) };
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

const MIN_QUOTE_CHARS = 8;
/** The same words this often on one page, always inside other words, are not a real quote. */
const MAX_TRIES = 100;

function contains(page: Squeezed, quote: string): boolean {
  let from = page.text.indexOf(quote);
  for (let tries = 0; from >= 0 && tries < MAX_TRIES; tries += 1) {
    if (standsAlone(page.source, page.at[from], page.at[from + quote.length - 1])) {
      return true;
    }
    from = page.text.indexOf(quote, from + 1);
  }
  return false;
}

/** A page's text in the forms that quotes are looked up in. Kept as long as the page itself. */
const prepared = new WeakMap<{ text: string }, Squeezed[]>();

export function preparePage(page: { text: string }): Squeezed[] {
  let forms = prepared.get(page);
  if (!forms) {
    // Some single characters turn into eighteen, so the length is cut again.
    // In pieces, because a long run of loose accents takes far longer than the same text cut up.
    const source = (page.text.slice(0, PAGE_CHARS).match(/[^]{1,1000}/g) ?? [])
      .map((piece) => piece.normalize("NFKC"))
      .join("")
      .slice(0, PAGE_CHARS);
    // A word split over two lines: "insur-\nance".
    const joined = source.replace(/(\p{L})[-‐]\s+(?=\p{Ll})/gu, "$1");
    forms = [squeeze(source), ...(joined === source ? [] : [squeeze(joined)])];
    prepared.set(page, forms);
  }
  return forms;
}

/** Looks for the words of `quote` on a page as one passage, exactly as written. */
export function quoteFinder(quote: string): (page: { text: string }) => boolean {
  // Quote marks around it and the full stop after it are the writer's, not the page's.
  const plain = quote
    .normalize("NFKC")
    .trim()
    .replace(/^["'“”‘’\s]+|["'“”‘’\s.,;:]+$/gu, "");
  const wanted = squeeze(plain).text;
  return (page) =>
    wanted.length >= MIN_QUOTE_CHARS && preparePage(page).some((form) => contains(form, wanted));
}

/**
 * The words of a page without Markdown marks and link targets, which no reader sees. Pages can be
 * hostile, so every pattern here has a bound: an open-ended one could keep the gateway busy.
 */
export function withoutMarkdown(text: string): string {
  return text
    .replace(/!\[(?:[^\][\n]|\n(?!\n)){0,500}\]\([^)\n]{0,2000}\)/g, "")
    .replace(/\[((?:[^\][\n]|\n(?!\n)){0,500})\]\([^)\n]{0,2000}\)/g, "$1")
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
