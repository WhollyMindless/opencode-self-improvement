// Which ledger evidence a capture prompt lists, across several passes of one
// session. With captureDelta and captureOnSignal both off the transcript
// cursor never moves, so the ledger needs its own record of what a model has
// already answered. Without it one observation rides every later prompt.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { resetCaptureCursors } from "../../src/capture/policy.ts";
import { CaptureRequestError } from "../../src/capture/request.ts";
import { resetState, session } from "../../src/core/state.ts";
import { dateStr } from "../../src/core/time.ts";
import { SESSION_CAP } from "../../src/core/lru.ts";
import { resetCaptureCooldowns, resetSessionModels } from "../../src/index.ts";
import { type LoadedPlugin, loadPlugin, withTempStore } from "../harness.ts";
import { readEvidenceLog } from "../helpers/logfmt.ts";
import { waitFor } from "../helpers/wait-for.ts";

const SID = "offered";
const FINDING = "TypeError: conversion from dict to Decimal is not supported";
const PROBE =
  "{'a': 1} TypeError conversion from dict to Decimal is not supported\n";
const OTHER = "ValueError: coefficient must be a tuple of digits";
const OTHER_PROBE = "[0, 1] ValueError coefficient must be a tuple of digits\n";

describe("a capture prompt offers each ledger observation once", () => {
  const fixture = withTempStore({ prefix: "osi-offered-" });
  let plugin: LoadedPlugin;
  let calls = 0;

  beforeEach(() => {
    calls = 0;
    resetState();
    resetCaptureCursors();
    resetCaptureCooldowns();
    resetSessionModels();
  });
  afterEach(async () => {
    await plugin?.cleanup();
  });

  async function load(options: Record<string, unknown> = {}) {
    const repo = join(fixture.root, "repo");
    mkdirSync(repo, { recursive: true });
    plugin = await loadPlugin(repo, { captureModel: "fake/model", ...options });
    plugin.capture.generate.response = "[]";
    plugin.capture.context.messages = [
      { role: "user", content: "Probe the decimal field. ".repeat(10) },
      { role: "assistant", content: "I probed it with a few inputs." },
    ];
  }

  const prompt = () =>
    plugin.sessionHooks.prompt!({
      sessionID: SID,
      prompt: { text: "Next, rename the header on the page." },
    });

  const run = (command: string, output: string, exit = 0) =>
    plugin["tool.execute.after"](
      {
        tool: "bash",
        sessionID: SID,
        callID: `${SID}-${++calls}`,
        args: { command },
      },
      { output, metadata: { exit } },
    );

  /** Runs one turn-end pass to its terminal receipt and returns its prompt. */
  async function capture({
    whileAnswering,
    expectedReason,
  }: {
    whileAnswering?: () => Promise<void>;
    expectedReason?: string;
  } = {}): Promise<string> {
    const day = dateStr();
    const finishes = () => {
      const today = dateStr();
      const receipts = readEvidenceLog(day);
      if (today !== day) receipts.push(...readEvidenceLog(today));
      return receipts.filter(
        (e) => e.ev === "auto_capture_finish" && e.session === SID,
      );
    };
    const before = finishes().length;
    const finished = () => finishes()[before];
    const generated = plugin.capture.generate;
    const callsBefore = generated.calls.length;
    resetCaptureCooldowns();
    plugin.capture.events.push({
      type: "session.execution.succeeded",
      data: { sessionID: SID },
    });
    if (whileAnswering) {
      await waitFor(() => generated.calls.length > callsBefore || finished(), {
        boundMs: 6000,
        message: "turn end dispatched, waiting for the parked capture provider",
      });
      expect(generated.calls).toHaveLength(callsBefore + 1);
      expect(finished()).toBeUndefined();
      await whileAnswering();
    }
    const receipt = await waitFor(finished, {
      boundMs: 6000,
      message: "waiting for auto_capture_finish after turn end",
    });
    if (expectedReason) expect(receipt.reason).toBe(expectedReason);
    return String(generated.calls.at(-1)?.prompt);
  }

  for (const prompted of [true, false])
    test(`an answered finding is not offered again (${prompted ? "with" : "without"} user prompts)`, async () => {
      await load();
      if (prompted) await prompt();
      await run("python probe.py", PROBE);
      expect(await capture()).toContain(`Finding: ${FINDING}`);
      for (let i = 0; i < 2; i++) {
        if (prompted) await prompt();
        await run("ls", "page.html");
        expect(await capture()).not.toContain(`Finding: ${FINDING}`);
      }
    });

  test("a new finding in the same turn is still offered", async () => {
    await load();
    await prompt();
    await run("python probe.py", PROBE);
    await capture();
    await run("python other.py", OTHER_PROBE);
    const second = await capture();
    expect(second).toContain(`Finding: ${OTHER}`);
    expect(second).not.toContain(`Finding: ${FINDING}`);
  });

  test("a later pass sees a new command failure in the same tracked turn", async () => {
    await load({ captureOnSignal: true });
    await prompt();
    await run("bun test ./one.test.ts", "1 fail", 1);
    expect(await capture()).toContain("one.test.ts");
    await run("bun test ./two.test.ts", "1 fail", 1);
    const second = await capture();
    expect(second).toContain("two.test.ts");
    expect(second).not.toContain("one.test.ts");
  });

  test("an unlisted command in the same family is still available", async () => {
    await load();
    await run("bun test ./one.test.ts", "1 fail", 1);
    await run("bun test ./two.test.ts", "1 fail", 1);
    expect(await capture()).toContain("one.test.ts");
    expect(await capture()).toContain("two.test.ts");
  });

  test("a resumed session does not inherit an evicted ledger's call boundary", async () => {
    await load({ captureOnSignal: true });
    await prompt();
    await run("ls", "first");
    await run("bun test ./one.test.ts", "1 fail", 1);
    await capture();
    for (let i = 0; i < SESSION_CAP; i++) session("other-" + i);
    await prompt();
    await prompt();
    await run("bun test ./resumed.test.ts", "1 fail", 1);
    expect(await capture()).toContain("resumed.test.ts");
  });

  test("without turn tracking a later pass offers findings beyond the first eight", async () => {
    await load({ captureOnSignal: true });
    for (let i = 0; i < 9; i++)
      await run(
        "python probe.py",
        PROBE.replace("conversion", "step" + i + " conversion"),
      );
    const first = await capture();
    expect(first).toContain("Finding: TypeError: step7");
    expect(first).not.toContain("Finding: TypeError: step8");
    const second = await capture();
    expect(second).toContain("Finding: TypeError: step8");
    expect(second).not.toContain("Finding: TypeError: step7");
  });

  test("a finding that happens again is offered again", async () => {
    await load();
    await run("python probe.py", PROBE);
    await capture();
    await run("python probe.py", PROBE);
    expect(await capture()).toContain(`Finding: ${FINDING}`);
  });

  test("a finding recorded while the model is answering is kept for the next pass", async () => {
    await load();
    await run("python before.py", PROBE);
    const gate = Promise.withResolvers<void>();
    plugin.capture.generate.park = gate.promise;
    try {
      const first = await capture({
        expectedReason: "completed",
        whileAnswering: async () => {
          await run("python during.py", PROBE);
          gate.resolve();
        },
      });
      expect(first).toContain(`Finding: ${FINDING}`);
      expect(first).toContain("Command excerpt: python before.py");
    } finally {
      gate.resolve();
      plugin.capture.generate.park = undefined;
    }
    const second = await capture();
    expect(second).toContain(`Finding: ${FINDING}`);
    expect(second).toContain("Command excerpt: python during.py");
    expect(second).not.toContain("Command excerpt: python before.py");
    expect(plugin.capture.generate.calls).toHaveLength(2);
  });

  test("a pass that failed or gave no readable answer offers the finding again", async () => {
    await load();
    await run("python probe.py", PROBE);
    plugin.capture.generate.throws = new Error("connection reset");
    await capture();
    plugin.capture.generate.throws = undefined;
    plugin.capture.generate.response = '[{"type":"learning","sco';
    expect(await capture()).toContain(`Finding: ${FINDING}`);
    plugin.capture.generate.response = "[]";
    expect(await capture()).toContain(`Finding: ${FINDING}`);
    expect(await capture()).not.toContain(`Finding: ${FINDING}`);
  });

  test("a pass that timed out offers the finding again", async () => {
    await load();
    await run("python probe.py", PROBE);
    // The deadline's own error, not a short real deadline: that one also covers
    // preparation, so a slow machine can expire before the model is reached.
    plugin.capture.generate.throws = new CaptureRequestError("request_timeout");
    await capture({ expectedReason: "request_timeout" });
    plugin.capture.generate.throws = undefined;
    expect(await capture()).toContain(`Finding: ${FINDING}`);
  });

  test("an answered command failure is not offered again until it fails again", async () => {
    await load();
    await run("bun test ./cart.test.ts", "1 fail", 1);
    const listed = "- test — bun test ./cart.test.ts";
    const first = await capture();
    expect(first).toContain("ATTESTED FAILURES");
    expect(first).toContain(listed);
    await run("ls", "page.html");
    expect(await capture()).not.toContain(listed);
    await run("bun test ./cart.test.ts", "1 fail", 1);
    expect(await capture()).toContain(listed);
  });
});
