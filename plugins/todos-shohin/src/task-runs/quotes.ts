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
      continue;
    }
    for (const plain of (SAME[char] ?? char).toLowerCase()) {
      text += plain;
      at.push(index);
    }
  }
  return { text, at };
}

const WORD = /[\p{L}\p{N}]/u;

/** Whether the match stands on its own: not the end of a longer word, or part of a longer number. */
function standsAlone(source: string, first: number, last: number): boolean {
  const before = source[first - 1] ?? " ";
  const after = source[last + 1] ?? " ";
  const startsWithNumber = /\d/.test(source[first]);
  const endsWithNumber = /\d/.test(source[last]);
  if (WORD.test(before) || (startsWithNumber && /[-–−+.,\p{Sc}]/u.test(before))) {
    return false;
  }
  if (WORD.test(after)) {
    return false;
  }
  return !(endsWithNumber && (after === "%" || /^[.,]\d/.test(source.slice(last + 1, last + 3))));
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

/** A web address in running text. Only an opened page, in `sources`, may carry one. */
export function hasAddress(text: string): boolean {
  return /[a-z][a-z0-9+.-]*:\/\/|\bwww\.|\b[a-z0-9-]+\.[a-z]{2,}[/?#]\S/i.test(text);
}
