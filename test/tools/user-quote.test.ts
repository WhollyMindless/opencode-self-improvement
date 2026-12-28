import { describe, expect, test } from "bun:test";
import { isUserQuote } from "../../src/tools/user-quote.ts";

describe("isUserQuote", () => {
  const messages = ["The staging port is 4417.", "Please  remember\nthis!"];
  const cases: [string, boolean, string][] = [
    ["remember this", true, "case, spacing and line breaks are ignored"],
    ["staging port is 4417", true, "an earlier message counts"],
    ["4417. Please remember this", false, "a quote cannot span messages"],
    ["the staging port is 4418", false, "the words must match"],
    ["the", false, "a stray word proves nothing"],
    ["  \n", false, "an empty quote proves nothing"],
  ];
  for (const [quote, expected, why] of cases)
    test(why, () => expect(isUserQuote(quote, messages)).toBe(expected));

  test("a short answer counts when it is the whole message", () => {
    expect(isUserQuote("yes", ["Save that port?", "Yes"])).toBe(true);
    expect(isUserQuote("yes", ["yes, but not that one"])).toBe(false);
  });
});
