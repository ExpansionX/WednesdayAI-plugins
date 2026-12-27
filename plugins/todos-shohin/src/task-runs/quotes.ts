// PDFs and web pages break lines, hyphenate words and use typographic quotes, so a true quote is
// compared by its letters and digits only.
function letters(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

const MIN_QUOTE_LETTERS = 8;

/** Whether the words of `quote` appear, in order and together, in `source`. */
export function hasQuote(source: string, quote: string): boolean {
  // An ellipsis joins parts that each have to be there, in order.
  const parts = quote
    .split(/\s*(?:\.\.\.|…)\s*/)
    .map(letters)
    .filter(Boolean);
  if (parts.length === 0 || parts.some((part) => part.length < MIN_QUOTE_LETTERS)) {
    return false;
  }
  const page = letters(source);
  let from = 0;
  for (const part of parts) {
    const at = page.indexOf(part, from);
    if (at < 0) {
      return false;
    }
    from = at + part.length;
  }
  return true;
}
