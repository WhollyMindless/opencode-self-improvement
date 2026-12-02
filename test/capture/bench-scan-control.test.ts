// The scan-count control of `bench/runners/availability-policy-compare.ts`,
// pinned shape by shape without the bench and without an inference server.
//
// The control as shipped asserted `restatements === tagged.length`, which reads
// red on a healthy refusal (verdicts=1 restatements=1 and ZERO tagged rows —
// the shape `capture-available.test.ts` pins) and green only when the fixture
// contains no candidate at all: it measured the fixture, not the code.
// WhollyMindless found it in review on #639; these are the shapes the extracted
// predicate must separate deterministically.
import { describe, expect, test } from "bun:test";
import { scanControlHolds } from "../../bench/lib/scan-control.ts";

describe("scan control", () => {
  test("a healthy refusal holds: one candidate matched, refused, stored nowhere", () => {
    // The case the shipped predicate failed — `1 === 0` read red on the
    // correct behaviour the control exists to accept.
    expect(
      scanControlHolds({ verdicts: 1, restatements: 1, taggedRows: 0 }),
    ).toBe(true);
  });

  test("zero candidates holds: no verdicts, no refusals, nothing tagged", () => {
    expect(
      scanControlHolds({ verdicts: 0, restatements: 0, taggedRows: 0 }),
    ).toBe(true);
  });

  test("red when a refused candidate leaked into the store as a tagged row", () => {
    expect(
      scanControlHolds({ verdicts: 1, restatements: 1, taggedRows: 1 }),
    ).toBe(false);
  });

  test("red when a matched candidate escaped unrefused", () => {
    expect(
      scanControlHolds({ verdicts: 2, restatements: 1, taggedRows: 0 }),
    ).toBe(false);
  });

  test("red when stored tagged rows sit behind no scan verdicts", () => {
    expect(
      scanControlHolds({ verdicts: 0, restatements: 0, taggedRows: 1 }),
    ).toBe(false);
  });
});
