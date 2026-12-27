import { describe, expect, it } from "vitest";
import { hasAddress, hasQuote } from "./quotes.ts";

describe("hasQuote", () => {
  it.each([
    ["The excess is\n$500 per claim.", "the excess is $500 per claim"],
    ["Our insur-\nance covers theft", "Our insurance covers theft"],
    ["We don’t pay – ever – for floods", "“We don't pay - ever - for floods.”"],
    ["7.2 A well-\nknown exclusion applies", "a well-known exclusion applies"],
  ])("finds %j", (page, quote) => {
    expect(hasQuote(page, quote)).toBe(true);
  });

  it.each([
    ["You are unable to claim for flood damage", "able to claim for flood damage"],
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

describe("hasAddress", () => {
  it.each(["https://a.test", "see www.a.test", "a.com/pay", "a.com?x=1", "javascript://x"])(
    "finds %j",
    (text) => expect(hasAddress(text)).toBe(true),
  );
  it.each(["and/or 5.5/10", "Clause 7.2(a)", "Ask AAMI.com.au.", "e.g. this", "24/7"])(
    "allows %j",
    (text) => expect(hasAddress(text)).toBe(false),
  );
});
