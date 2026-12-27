import { expect, test } from "bun:test";
import {
  consistent,
  decide,
  names,
  parseMode,
  record,
  summarize,
} from "../../bench/performance/policy.ts";

const batch = (median: number) => ({ median, p95: median, noisy: false });
const ref = batch(10);

test("median and nearest-rank p95 use all twenty values without timing CI", () => {
  const samples = Array.from({ length: 20 }, (_, i) => 20 - i);
  expect(summarize(samples, 1)).toEqual({ median: 10.5, p95: 19, noisy: true });
  expect(summarize([...Array(18).fill(1), 50, 100], 1)).toEqual({
    median: 1,
    p95: 50,
    noisy: false,
  });
  for (const invalid of [
    [],
    Array(19).fill(1),
    Array(20).fill(0),
    Array(20).fill(NaN),
    Array(20).fill(Infinity),
  ])
    expect(() => summarize(invalid, 1)).toThrow();
});
test("p95 is diagnostic and both material thresholds must be met", () => {
  expect(decide(ref, { ...ref, p95: 1000 }, 1)).toBe("pass");
  expect(decide(ref, batch(11), 1)).toBe("warning");
  expect(decide(ref, batch(12), 1)).toBe("warning");
  expect(decide(ref, batch(13), 4)).toBe("warning");
  expect(decide(ref, batch(13), 3)).toBe("confirm");
  expect(decide(ref, batch(13), 3, batch(13))).toBe("regression");
});
test("noise, disagreement and a failed confirmation are inconclusive", () => {
  const noisy = { ...batch(14), noisy: true };
  expect(decide(ref, noisy, 1)).toBe("inconclusive");
  for (const b of [noisy, batch(12), batch(20)])
    expect(decide(ref, batch(14), 1, b)).toBe("inconclusive");
  expect(consistent(ref, batch(13), 1)).toBe(false);
});
test("acceptance requires one known case and a reason", () => {
  expect(parseMode([])).toEqual({ kind: "check" });
  for (const args of [
    ["--init"],
    ["--accept", "write"],
    ["--accept", "all", "--reason", "why"],
    ["--accept", "write", "--reason", " "],
    ["--accept", "write", "--accept", "recall", "--reason", "why"],
  ])
    expect(() => parseMode(args)).toThrow();
});
test("initialization is complete and exclusive, acceptance preserves unrelated cases and old commits", () => {
  const all = Object.fromEntries(names.map((n) => [n, ref]));
  const init = { kind: "init", reason: "reference" } as const;
  const accept = {
    kind: "accept",
    name: "write",
    reason: "extra validation",
  } as const;
  const first = record(undefined, "machine", "abc", init, all);
  expect(() => record(undefined, "machine", "abc", init, {})).toThrow();
  expect(() => record(first, "machine", "def", init, all)).toThrow();
  expect(() => record(first, "other", "def", accept, all)).toThrow();
  const next = record(first, "machine", "def", accept, {
    write: batch(15),
    recall: batch(99),
  });
  expect(next.cases.recall).toEqual(first.cases.recall);
  expect(
    next.cases.write.map((e) => [e.commit, e.stats.median, e.reason]),
  ).toEqual([
    ["abc", 10, "reference"],
    ["def", 15, "extra validation"],
  ]);
});
