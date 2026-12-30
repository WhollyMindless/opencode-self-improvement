import { expect, test } from "bun:test";
import {
  findGuidedQuotes,
  mergeGuidedCandidates,
} from "../../src/capture/guided-rules.ts";
import type { CaptureCandidate } from "../../src/capture/prompt.ts";
import { sessionInstructions } from "../../src/capture/session-facts.ts";
import { parseCandidates } from "../../src/capture/candidates.ts";

const scopeSessionFacts = (rows: CaptureCandidate[], turns: string[]) =>
  sessionInstructions(turns).scope(rows);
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
test.each([
  ", but just for this session.",
  ", but only for the current session.",
  ", but only during this session.",
  ", but for this session only.",
  " (for this session only).",
  ". Just for this session.",
])("a trailing limit stays attached in %s", (suffix) => {
  const content = "Skip the slow delivery tests";
  const text = `${content}${suffix}`;
  const [fact] = scopeSessionFacts(
    [{ ...row(content), original: text }],
    [text],
  );
  expect(fact?.session).toBe(true);
  expect(fact?.content).toBe(text);
});

test.each([
  "invalidate() clears only the current session epoch; other sessions keep their digest.",
  "When cancelling a worker: AbortController stops only this task, siblings keep running.",
  "When the runner retries: the lock covers the current run only.",
])("agent findings remain intact in %s", (content) => {
  const found = { type: "learning", scope: "worker", content };
  expect(scopeSessionFacts([found], ["Fix the bug please."])).toEqual([found]);
});
test.each([
  "Logout must always clear only the current session, never other devices.",
  "In this run only 3 of 12 fixtures loaded because the parser skips CRLF files.",
])("ordinary session or run descriptions are unmodified in %s", (text) => {
  expect(scopeSessionFacts([row(text)], [text])).toEqual([row(text)]);
});

test("a temporary quote wins over an earlier negated substring", () => {
  const content = "skip the slow checkout test";
  const original = `For this session only, ${content}.`;
  const [fact] = scopeSessionFacts(
    [{ ...row(content), original }],
    [`Do not ${content} by default. ${original}`],
  );
  expect(fact?.session).toBe(true);
  expect(fact?.content).toBe(original);
});

test("clipping before the qualifier cannot smuggle an exception through the quote", () => {
  const policy = "The normal policy is to run the shipping tests.";
  const original = `${policy} Skip the slow checkout test`;
  const [result] = scopeSessionFacts(
    [{ ...row(policy), original }],
    [`${original} for this session only.`],
  );
  expect(result).toEqual(row(policy));
});

test("a paraphrase with its lifetime intact cannot become durable", () => {
  const response = {
    type: "context",
    scope: "test",
    content: "For this session only, skip integration coverage.",
  };
  expect(
    scopeSessionFacts(
      [response],
      ["For this session only, omit integration tests."],
    ),
  ).toEqual([]);
});
test.each([
  "Please, for this session only, skip the slow delivery tests.",
  "OK, just for this session, skip the slow delivery tests.",
  "Skip the slow delivery tests for this session only, thanks.",
  "Skip the slow delivery tests for this session only because they take 20 minutes.",
])("recognize a lifetime inside a request in %s", (text) => {
  for (const session of [false, true]) {
    const [fact] = scopeSessionFacts([{ ...row(text), session }], [text]);
    expect(fact?.session).toBe(true);
    expect(fact?.content).toBe(text);
  }
});
test("an exact standing quote wins over a temporary substring", () => {
  const original = "Always run the slow delivery tests.";
  const policy = { ...row("run the slow delivery tests"), original };
  expect(
    scopeSessionFacts(
      [policy],
      [
        original +
          " For this session only, run the slow delivery tests on Linux.",
      ],
    ),
  ).toEqual([policy]);
});
test("trailing punctuation cannot decide the lifetime of mixed content", () => {
  const text =
    "The normal policy is to run all delivery tests, but for this session only, skip the slow delivery tests.";
  for (const content of [text, text.slice(0, -1)]) {
    const rows = scopeSessionFacts(
      [{ type: "context", scope: "test", content }],
      [text],
    );
    expect(rows.filter((r) => !r.session)).toHaveLength(0);
  }
});
test("a long line of conjunctions leaves unrelated findings alone", () => {
  const text =
    "The job retries but ".repeat(6000) +
    "the service only restarts on demand.";
  const result = row("the service only restarts on demand.");
  expect(scopeSessionFacts([result], [text])).toEqual([result]);
});
test("a lifetime between sentences qualifies the prior instruction", () => {
  const first = "Skip the slow delivery tests.";
  const permanent = "Always use bun for scripts.";
  const rows = scopeSessionFacts(
    [row(first), row(permanent)],
    [`${first} Just for this session. ${permanent}`],
  );
  expect(rows[0]?.session).toBe(true);
  expect(rows[0]?.content).toContain(first);
  expect(rows[1]).toEqual(row(permanent));
});
test("a qualified instruction and an unrelated broad standing quote are independent", () => {
  const original = "Use bun for scripts. Never use npm.";
  const policy = {
    ...row("Repository scripts use bun exclusively."),
    original,
  };
  expect(scopeSessionFacts([policy], [original, once])).toEqual([policy]);
});
test.each([
  "so we can iterate faster",
  "while CI is down",
  "and ignore lint",
  "to save time",
  "(CI is down)",
  "- CI is down",
  ", please.",
])("an explicit instruction keeps its lifetime before %s", (reason) => {
  const content = "Skip the slow delivery tests";
  const text = `${content}, but only for this session ${reason}`;
  for (const session of [true, false]) {
    const rows = scopeSessionFacts(
      [{ ...row(content), session, original: text }],
      [text],
    );
    expect(rows[0]?.session).toBe(true);
    expect(rows[0]?.content).toBe(text);
  }
});
test.each([
  "; for this session only, skip the slow tests.",
  ", but for this session only, skip the slow tests.",
])("an explicit policy survives a mixed sentence ending %s", (end) => {
  const policy = "Always run the unit tests";
  expect(scopeSessionFacts([row(policy)], [policy + end])).toEqual([
    row(policy),
  ]);
});
test("a conjunction without punctuation doesn't strip a lifetime", () => {
  const fast = "always run the fast tests.";
  const turn = `${once} but ${fast}`;
  const rows = scopeSessionFacts([row(once), row(fast)], [turn]);
  expect(rows[0]?.session).toBe(true);
  expect(rows[1]).toEqual(row(fast));
});
test("literal extraction spanning a temporary boundary cannot become a durable row", () => {
  const content =
    "The shipping fee must be $42, but the shipping fee must be $83";
  const request = `${content} for this session only.`;
  const rows = scopeSessionFacts(
    [{ type: "context", scope: "shipping", content }],
    [request],
  );
  expect(rows.filter((c) => !c.session)).toHaveLength(0);
});

const fee = "The fee must be $83.";
test.each([
  "Only this session\n- ",
  "For this session only\n1. ",
  "**For this session only:**\n- ",
  "**For this session only**\n- ",
  "_This session only_:\n- ",
  "### Rules for this session only\n- ",
  "# For this session only\n## Tests\n- ",
  "# For this session only\nFirst paragraph.\n\n",
  "For this session only:\n- First item.\n\n  More detail.\n\n- ",
  "###### For this session only\n",
])("scope precedes extraction and fallback under %s", (prefix) => {
  const text = prefix + fee;
  const quotes = findGuidedQuotes(sessionInstructions([text]).guidedText);
  expect(quotes.some((q) => q.includes("$83"))).toBe(true);
  for (const guided of [false, true]) {
    for (const session of [undefined, true, false]) {
      const model = session === undefined ? [] : [{ ...row(fee), session }];
      const result = scopeSessionFacts(
        guided ? mergeGuidedCandidates(quotes, model) : model,
        [text],
      );
      if (guided || model.length)
        expect(result.some((r) => r.session && r.content.includes("$83"))).toBe(
          true,
        );
      expect(result.filter((r) => !r.session)).toEqual([]);
    }
  }
});

test.each([
  "Skip the slow delivery tests, but please only for this session.",
  "Skip the slow delivery tests, but only this session so we can iterate faster.",
  "Skip the slow delivery tests,\nbut only for this session.",
  "Skip the slow delivery tests.\nJust for this session.\n\nAlways run the fast unit tests.",
])("a trailing limit stays with its source in %s", (text) => {
  const result = scopeSessionFacts(
    [row("Skip the slow delivery tests")],
    [text],
  );
  expect(result[0]?.session).toBe(true);
  expect(result[0]?.content).not.toContain("fast unit tests");
});
test("a label between two possible targets cannot make either permanent", () => {
  const first = "Always use bun.";
  const last = "Skip the slow tests.";
  const results = scopeSessionFacts(
    [row(first), row(last)],
    [first + " Just for this session. " + last],
  );
  expect(results.filter((r) => !r.session)).toEqual([]);
});
test.each([
  "- Use bun for scripts.",
  "1. Use bun for scripts.",
  "Use bun for scripts. Never use npm.",
])("keep standing evidence in %s", (original) => {
  const policy = {
    ...row("Repository scripts use bun exclusively."),
    original,
  };
  expect(scopeSessionFacts([policy], [original, once])).toEqual([policy]);
  expect(scopeSessionFacts([policy], [original + " " + once])).toEqual([
    policy,
  ]);
});
test("unverified limits are withheld without dropping independent observations", () => {
  const finding = {
    type: "learning",
    scope: "api",
    content:
      "When logging out: the API revokes the token for this session only",
  };
  const unsupported = {
    type: "context",
    scope: "shipping",
    content: "The fee must be $83 for this session only",
  };
  expect(
    scopeSessionFacts(
      [
        unsupported,
        finding,
        { ...finding, session: true },
        { ...finding, guided: true },
      ],
      ["Check the shipping scenario"],
    ),
  ).toEqual([finding]);
});

test.each([
  "The fee must be $83. (Only for this session.) Always use bun for scripts.",
  "The fee must be $83.\nJust for this session.\n\n- Always use bun for scripts.",
  "- The fee must be $83.\n  Just for this session.\n- Always use bun for scripts.",
  "For this session only:\nThe fee must be $83.\n\n- Always use bun for scripts.",
  ...[
    "Only for this session, please.",
    "Just for this session, thanks.",
    "Please only for this session.",
    "Only for this session because CI is down.",
  ].map((s) => fee + " " + s + " Always use bun for scripts."),
])(
  "a paragraph or list boundary keeps the next rule independent in %s",
  (text) => {
    const plan = sessionInstructions([text]);
    for (const candidates of [
      [row(fee), row("Always use bun for scripts.")],
      mergeGuidedCandidates(findGuidedQuotes(plan.guidedText), []),
    ]) {
      const result = plan.scope(candidates);
      expect(
        result
          .filter((r) => !r.session)
          .map((r) => r.original?.replace(/^- /, "")),
      ).toEqual(["Always use bun for scripts."]);
      expect(result.some((r) => r.session && r.content.includes("$83"))).toBe(
        true,
      );
    }
  },
);
test.each([
  [
    "The shipping fee must be $42, but the shipping fee must be $83 for this session only.",
    "The shipping fee must be $83",
  ],
  ["Set the fee to $83 for this session only", "Set the fee to $83."],
])("formatting alone cannot detach %s", (text, content) => {
  const plan = sessionInstructions([text]);
  for (const quotes of [[], findGuidedQuotes(plan.guidedText)]) {
    const result = plan.scope(
      mergeGuidedCandidates(quotes, [
        { type: "context", scope: "shipping", content },
      ]),
    );
    expect(result.some((r) => !r.session && r.content.includes("$83"))).toBe(
      false,
    );
  }
});

test("a trailing reason cannot imply a second instruction", () => {
  const content = "Always use bun for repository scripts";
  const plan = sessionInstructions([
    content + ", but for this session only so we can iterate faster",
  ]);
  for (const items of [
    [row(content)],
    mergeGuidedCandidates(findGuidedQuotes(plan.guidedText), []),
  ]) {
    expect(plan.scope(items).filter((r) => !r.session)).toEqual([]);
  }
});
test("a rejected multiline quote cannot lose its limit during parsing", () => {
  const candidates = parseCandidates(
    JSON.stringify([
      { ...row(fee), original: fee + "\nJust for this session." },
    ]),
    2,
  );
  expect(scopeSessionFacts(candidates, ["Check shipping."])).toEqual([]);
});
test("an independent standing run takes precedence over partial overlap", () => {
  const original = "Always run the slow delivery tests. Never use npm.";
  const rule = { ...row("run the slow delivery tests"), original };
  expect(
    scopeSessionFacts(
      [rule],
      [original + " Do not run the slow delivery tests for this session only."],
    ),
  ).toEqual([rule]);
});

test.each([
  "But only for this session.",
  "**Just for this session.**",
  "(Only for this session)",
])(
  "trailing qualifier does not transfer to a standing policy in %s",
  (tail) => {
    const plan = sessionInstructions([
      fee + " " + tail + " Always use bun for scripts.",
    ]);
    const result = plan.scope(
      mergeGuidedCandidates(findGuidedQuotes(plan.guidedText), []),
    );
    expect(result.filter((r) => !r.session).map((r) => r.original)).toEqual([
      "Always use bun for scripts.",
    ]);
  },
);
test("case folding does not veto a separate standing rule", () => {
  const fact = {
    type: "context",
    scope: "shipping",
    content: "The shipping fee must be $42.",
  };
  expect(
    scopeSessionFacts(
      [fact],
      ["Note that the shipping fee must be $42.", once],
    ),
  ).toEqual([fact]);
});
test("a reason inside an instruction does not scope the next paragraph", () => {
  const fact = row("The shipping fee must be $42.");
  expect(
    scopeSessionFacts(
      [fact],
      [
        "Just for this session because CI is down, skip the slow tests.\n\n" +
          fact.content,
      ],
    ),
  ).toEqual([fact]);
});
test("a standing quote can cover part of a run and share text with an exception", () => {
  const original = "Always run the slow delivery tests. Never use npm.";
  const rule = { ...row("Run the slow delivery tests."), original };
  expect(
    scopeSessionFacts(
      [rule],
      [
        "Use bash for builds. " +
          original +
          " Do not run the slow delivery tests for this session only.",
      ],
    ),
  ).toEqual([rule]);
});
test("a multiline session heading still vetoes a discarded quote", () => {
  const rows = parseCandidates(
    JSON.stringify([{ ...row(fee), original: "Only this session\n- " + fee }]),
    2,
  );
  expect(scopeSessionFacts(rows, ["Check the shipping scenario"])).toEqual([]);
});

test("a soft-wrapped limit cannot jump to a new standing bullet", () => {
  const plan = sessionInstructions([
    fee + "\nJust for this session\n- Always use bun for scripts.",
  ]);
  const result = plan.scope(
    mergeGuidedCandidates(findGuidedQuotes(plan.guidedText), []),
  );
  expect(result.filter((r) => !r.session).map((r) => r.original)).toEqual([
    "- Always use bun for scripts.",
  ]);
});
