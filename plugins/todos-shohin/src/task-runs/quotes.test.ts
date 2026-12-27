import { describe, expect, it } from "vitest";
import { buildReport } from "./report.ts";
import { hasAddress, preparePage, quoteFinder, withoutMarkdown } from "./quotes.ts";

const hasQuote = (text: string, quote: string) => quoteFinder(quote)({ text });

describe("hasQuote", () => {
  it.each([
    ["The excess is\n$500 per claim.", "the excess is $500 per claim"],
    ["Our insur-\nance covers theft", "Our insurance covers theft"],
    ["We don’t pay – ever – for floods", "“We don't pay - ever - for floods.”"],
    ["The refund - less a fee - is paid in 5 days", "less a fee - is paid in 5 days"],
    ["We are covered—we never pay twice", "we never pay twice"],
    ["Deposit of $500 2 applies", "Deposit of $500 2 applies"],
    ["7.2 A well-\nknown exclusion applies", "a well-known exclusion applies"],
  ])("finds %j", (page, quote) => {
    expect(hasQuote(page, quote)).toBe(true);
  });

  it.each([
    ["You are unable to claim for flood damage", "able to claim for flood damage"],
    ["non-refundable deposit of $200", "refundable deposit of $200"],
    ["un- able to claim for floods", "able to claim for floods"],
    ["un\u00adable to claim for floods", "able to claim for floods"],
    ["excess of $500 2 applies", "excess of $5002 applies"],
    ["fees 10 50 200 dollars", "1050 200 dollars"],
    ["a return of - 5.2 percent", "5.2 percent"],
    ["the discount is 15 %", "the discount is 15"],
    ["$10.50 per claim", "$1,050 per claim"],
    ["-5.2 percent a year", "5.2 percent a year"],
    ["-5.2 percent a year", "52 percent a year"],
    ["the excess is 500.75", "the excess is 500"],
    ["the discount is 15%", "the discount is 15"],
    ["No. Claims are always paid", "No claims are always paid"],
    ["Theft is always covered. We never pay for flood", "Theft is always covered … for flood"],
    ["anything", "any"],
  ])("does not find in %j the quote %j", (page, quote) => {
    expect(hasQuote(page, quote)).toBe(false);
  });
});

describe("withoutMarkdown", () => {
  it("leaves the words a reader sees", () => {
    const page = "## Excess\n\n- Read the [Product Guide](https://a.test/g) before you **claim**";
    expect(hasQuote(withoutMarkdown(page), "Read the Product Guide before you claim")).toBe(true);
    expect(withoutMarkdown("[Product\nGuide](https://a.test/g)")).toBe("Product\nGuide");
    expect(withoutMarkdown("snake_case and 5 * 3")).toContain("snake_case");
  });
});

describe("hasAddress", () => {
  it.each([
    "https://a.test",
    "see www.a.test",
    "a.com/pay",
    "a.com?x=1",
    "javascript://x",
    "a.com:8443/x",
    "http:a.com",
    "1.2.3.4/?d=s",
    "пример.рф/x",
  ])("finds %j", (text) => expect(hasAddress(text)).toBe(true));
  it.each([
    "and/or 5.5/10",
    "Clause 7.2(a)",
    "Clause 1.2.3.4 applies",
    "Mail claims@insurer.com",
    "Ask AAMI.com.au.",
    "e.g. this",
    "24/7",
  ])("allows %j", (text) => expect(hasAddress(text)).toBe(false));
});

it("stays quick on pages made to be slow", () => {
  const started = performance.now();
  for (const piece of [
    "[",
    "![",
    "](",
    "[a](",
    "\n",
    " ",
    "- ",
    "*",
    "_",
    "a",
    "a.",
    "1.",
    "1 ",
    "a-",
    "://",
    "\ufdfa",
  ]) {
    const page = piece.repeat(100_000);
    withoutMarkdown(page);
    hasAddress(page);
    hasQuote(page, "the excess is $500");
  }
  expect(performance.now() - started).toBeLessThan(3000);
});

it("checks a huge report without keeping the gateway busy", () => {
  const readAt = "2026-01-01T00:00:00.000Z";
  for (const piece of [
    "The excess is payable on every claim. ",
    "1 ",
    "\ufdfa",
    "a",
    "\u0316\u0301",
    ".",
  ]) {
    const text = piece.repeat(Math.ceil(60_000 / piece.length)).slice(0, 60_000);
    const pages = Array.from({ length: 50 }, (_, index) => ({ page: index + 1, text }));
    for (const page of pages) {
      const started = performance.now();
      preparePage(page);
      expect(performance.now() - started).toBeLessThan(500);
    }
    const sources = Array.from({ length: 60 }, (_, index) => ({
      id: `s${index}`,
      file: "f1",
      page: 1,
      quote: `${piece.repeat(1000).slice(0, 990)}zq`,
    }));
    const started = performance.now();
    const result = buildReport(
      { summary: "x", sources },
      { files: { files: [{ ref: "f1", fileId: "a", name: "a.pdf", pages, readAt }], notRead: [] } },
    );
    expect(performance.now() - started).toBeLessThan(2500);
    expect(result.unconfirmed).toHaveLength(60);
  }
}, 60_000);
