import { expect, test } from "bun:test";
import { formatLine } from "../../src/core/logfmt/format.ts";
import {
  harnessActivityLines,
  summarizeHarnessActivity,
} from "../../src/status/harness-stats.ts";
import { captureLines } from "../../src/status/report.ts";
import { captureCost, captureHealth } from "../../src/status/metrics.ts";

const now = Date.parse("2026-12-12T10:00:00Z");
const from = now - 30 * 86_400_000;
function receipt(
  attempt: string,
  outcome: string,
  fields: Record<string, unknown> = {},
) {
  return formatLine({
    ev: "inference",
    ts: new Date(now - 50).toISOString(),
    harness: "test",
    started: now - 1000,
    attempt,
    outcome,
    selected: "provider/name",
    trigger: "idle",
    ...fields,
  });
}
const meter = {
  from,
  to: now,
  unit: "sdk" as const,
  complete: true,
  hostOnly: 8,
  plugin: 2,
};
const pair = [
  receipt("first", "failed"),
  receipt("retry", "completed", { trigger: "turn" }),
];

test("a completed SDK call does not establish that capture finished", () => {
  const lines = [
    formatLine({
      ev: "plugin_load",
      ts: new Date(now - 2000).toISOString(),
      capture: "on",
    }),
    formatLine({
      ev: "auto_capture_start",
      ts: new Date(now - 1100).toISOString(),
      sid: "s",
      trigger: "idle",
    }),
    receipt("attempt", "completed", { sid: "s" }),
  ];
  const stats = summarizeHarnessActivity(lines, [], 30, now);
  expect(stats.total.inference.completed).toBe(1);
  expect(stats.total.capture.calls).toBe(0);
  expect(captureLines(captureHealth(lines, 30, now))[0]).toContain(
    "no capture outcome",
  );
});

test("SDK outcomes use distinct attempts, latest terminal and original dispatch window", () => {
  const lines = [
    ...pair,
    ...pair,
    receipt("retry", "started"),
    receipt("retry", "failed", { ts: new Date(now - 99).toISOString() }),
    receipt("first", "started", { harness: "other", trigger: "compaction" }),
    receipt("timeout", "timed_out"),
    receipt("cancel", "cancelled", { started: from }),
    receipt("old", "completed", { started: from - 1 }),
    receipt("future", "completed", { ts: new Date(now + 1).toISOString() }),
    receipt("invalid", "strange"),
    receipt("legacy", "completed", { ev: "auto_capture_start" }),
    receipt("estimate", "completed", { ev: "capture_cost", prompt_chars: 40 }),
    receipt("usage", "completed", {
      ev: "session_usage",
      session: "s",
      input: 5,
      read: 1,
      write: 1,
      output: 1,
    }),
  ];
  const stats = summarizeHarnessActivity(lines, [], 30, now);
  expect(stats.total.inference).toMatchObject({
    initiated: 5,
    completed: 1,
    failed: 1,
    cancelled: 1,
    timed_out: 1,
    unknown: 1,
    overhead: null,
  });
  expect(
    stats.harnesses.map((x) => [x.harness, x.inference.initiated]),
  ).toEqual([
    ["other", 1],
    ["test", 4],
  ]);
  const report = harnessActivityLines(stats).join("\n");
  expect(report).toContain("cadence · provider/name × 1");
  expect(report).toContain("turn-end · provider/name × 3");
  expect(report).toContain("compaction · provider/name × 1");
  expect(report).toContain("request overhead unavailable");
  expect(report).not.toContain("retry");
});

test("overhead requires complete matching SDK coverage for every contributing harness", () => {
  const read = (c: typeof meter, lines = pair) =>
    summarizeHarnessActivity(
      { lines, storeCoverageComplete: true, coverage: new Map([["test", c]]) },
      [],
      30,
      now,
    );
  const partial = summarizeHarnessActivity(
    { lines: pair, coverage: new Map([["test", meter]]) },
    [],
    30,
    now,
  );
  expect(partial.harnesses[0]?.inference.overhead).toBe(25);
  expect(partial.total.inference.overhead).toBeNull();
  const stats = read(meter);
  expect(stats.total.inference.overhead).toBe(25);
  expect(harnessActivityLines(stats).join("\n")).toContain(
    "request overhead 25.00%",
  );
  for (const mismatch of [
    { from: from - 1 },
    { to: now + 1 },
    { unit: "http" },
    { plugin: 1 },
    { complete: false },
    { hostOnly: 0 },
    { hostOnly: -1 },
    { hostOnly: 1.5 },
  ])
    expect(
      read({ ...meter, ...mismatch } as typeof meter).total.inference.overhead,
    ).toBeNull();
  const onlyHits = [
    receipt("foreign", "completed", { ev: "memory_used", harness: "other" }),
  ];
  expect(
    summarizeHarnessActivity(
      {
        lines: pair,
        storeCoverageComplete: true,
        coverage: new Map([["test", meter]]),
      },
      onlyHits,
      30,
      now,
    ).total.inference.overhead,
  ).toBeNull();
  const mixed = [...pair, receipt("first", "completed", { harness: "other" })];
  expect(read(meter, mixed).total.inference.overhead).toBeNull();
  const coverage = new Map([
    ["test", meter],
    ["other", { ...meter, hostOnly: 2, plugin: 1 }],
  ]);
  expect(
    summarizeHarnessActivity(
      { lines: mixed, storeCoverageComplete: true, coverage },
      [],
      30,
      now,
    ).total.inference.overhead,
  ).toBe(30);
});

test("provider routes retain version and namespace syntax but hide token-shaped IDs", () => {
  const models = [
    "vertex/claude-sonnet-4@20250514",
    "cloudflare/@cf/meta/llama-3.1-8b-instruct",
    "azure/deployment+1",
    "google-vertex-anthropic/claude-opus-4-6@default",
    "requesty/model@eu",
    "openrouter/~model-latest",
  ];
  const lines = [
    ...models,
    "demo/gsk_0123456789abcdefABC",
    "demo/AKIA0123456789ABCDEF",
    "demo/user@example.com",
    "demo/sk_live_0123456789abcdef",
    "demo/~/weights",
    "demo/glpat-0123456789abcdefghij",
    "demo/C:/Users/hidden/weights",
    "demo/../etc/keys",
    "demo//home/user/weights",
    "demo/" + "abcdef1234567890".repeat(3),
  ].map((selected, i) => receipt(String(i), "completed", { selected }));
  const report = harnessActivityLines(
    summarizeHarnessActivity(lines, [], 30, now),
  ).join("\n");
  for (const model of models) expect(report).toContain(model);
  expect(report).toContain("turn-end · unknown × 10");
  expect(report).not.toMatch(
    /gsk_|abcdef1234567890|AKIA|example.com|glpat|sk_live|weights|etc/,
  );
});

test("outcomes identify which provider and purpose failed", () => {
  const lines = [
    receipt("a", "failed", { selected: "first/model" }),
    receipt("b", "completed", { selected: "second/model" }),
    receipt("c", "started", { selected: "first/model", trigger: "compaction" }),
  ];
  const report = harnessActivityLines(
    summarizeHarnessActivity(lines, [], 30, now),
  ).join("\n");
  expect(report).toContain("turn-end · first/model × 1 (1 failed)");
  expect(report).toContain("turn-end · second/model × 1 (1 completed)");
  expect(report).toContain("compaction · first/model × 1 (1 unknown)");
});

test("store counts retain private calls without exposing session, scope or untrusted labels", () => {
  const lines = [
    receipt("one", "completed", {
      sid: "private-session",
      selected: "local/private-model",
    }),
    receipt("two", "completed", { repo: "foreign", selected: "local/foreign" }),
    receipt("three", "completed", {
      selected: "bad/sk-0123456789abcdefABC",
      trigger: "private prose",
    }),
    receipt("four", "failed", {
      selected: "prompt with spaces",
      error: "candidate text",
    }),
  ];
  const stats = summarizeHarnessActivity(lines, [], 30, now);
  expect(stats.total.inference.initiated).toBe(4);
  const report = harnessActivityLines(stats).join("\n");
  expect(report).toContain("turn-end · private × 2");
  expect(report).not.toMatch(
    /foreign|private-model|private-session|sk-|private prose|prompt with spaces|candidate text/,
  );
  const own = summarizeHarnessActivity(
    { lines, sid: "private-session" },
    [],
    30,
    now,
  );
  expect(harnessActivityLines(own).join("\n")).toContain("local/private-model");
});

test("cost estimates deduplicate identified attempts but keep independent harnesses and legacy estimates", () => {
  const cost = (harness: string, attempt?: string) =>
    formatLine({
      ts: new Date(now).toISOString(),
      ev: "capture_cost",
      harness,
      attempt,
      prompt_chars: 40,
    });
  const stats = captureCost(
    [cost("a", "1"), cost("a", "1"), cost("b", "1"), cost("b")],
    30,
    now,
  );
  expect(stats.calls).toBe(3);
  expect(stats.estTokens).toBe(30);
});
