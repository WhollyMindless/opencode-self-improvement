import { expect, test } from "bun:test";
import { scopeSessionFacts } from "../../src/capture/session-facts.ts";
import { parseCandidates } from "../../src/capture/candidates.ts";

const standing = "Always run the slow delivery tests";
const once = "skip the slow delivery tests for this session only";
const row = (content: string) => ({
  type: "preference",
  scope: "test",
  content,
  original: content,
  guided: true,
});

test.each([[`${standing}, but ${once}.`], [`${once}, but ${standing}.`]])(
  "mixed lifetimes remain independent in %s",
  (turn) => {
    const rows = scopeSessionFacts([row(standing), row(once)], [turn]);
    expect(rows[0]).toEqual(row(standing));
    expect(rows[1]?.session).toBe(true);
    expect(rows[1]?.content).toContain(once);
    expect(rows[1]?.content).not.toContain(standing);
  },
);

test.each([
  "Use bun for all tasks, not only for this session.",
  "This policy is not for this session only.",
  "This policy isn't for this session only.",
  "This command is used only in this task runner.",
  "This session only failed because the cache was empty.",
  "The tests for this session only run on Linux.",
])("ordinary language keeps the existing candidate in %s", (turn) => {
  expect(scopeSessionFacts([row(turn)], [turn])).toEqual([row(turn)]);
});

test("a flag alone can withhold but cannot inject or invent facts", () => {
  const candidates = parseCandidates(
    JSON.stringify([
      { ...row(standing), session: true },
      { ...row(standing), session: "false" },
    ]),
    2,
  );
  expect(scopeSessionFacts(candidates, [standing])).toEqual([row(standing)]);
});

test("an unrelated turn cannot inherit a lifetime from the last user", () => {
  expect(
    scopeSessionFacts(
      [row(standing)],
      ["Skip testing for this session only.", standing],
    ),
  ).toEqual([row(standing)]);
});

test.each([
  "Skip the slow delivery tests, only this session.",
  "Just for this session, skip the slow delivery tests.",
  "Skip the slow delivery tests, but only for this session.",
  "For this session only skip the slow delivery tests.",
])("the qualifier stays with its instruction in %s", (turn) => {
  const [fact] = scopeSessionFacts([row(turn)], [turn]);
  expect(fact?.session).toBe(true);
  expect(fact?.content).toBe(turn);
});

test.each([`${once}. ${standing}.`, `${standing}. ${once}.`])(
  "a broad quote cannot swallow a standing rule in %s",
  (turn) => {
    const rule = { ...row(standing), original: turn };
    expect(scopeSessionFacts([rule], [turn])).toEqual([row(standing)]);
  },
);

test.each([
  "Skip the slow delivery tests this session only.",
  "Skip the slow delivery tests in this session only.",
  "During this session only, skip the slow delivery tests.",
  "Skip the slow delivery tests for the current session only.",
])(
  "recover an explicit lifetime with or without the model flag in %s",
  (text) => {
    for (const session of [true, false]) {
      const [fact] = scopeSessionFacts(
        [{ ...row(text), content: "Skip the slow delivery tests", session }],
        [text],
      );
      expect(fact?.session).toBe(true);
      expect(fact?.content).toBe(text);
    }
  },
);

test.each([
  `- ${standing}\n- ${once}`,
  `${standing}, and for this session only, skip lint`,
])("separate the permanent clause from the one-off in %s", (text) => {
  expect(scopeSessionFacts([row(standing)], [text])).toEqual([row(standing)]);
});
