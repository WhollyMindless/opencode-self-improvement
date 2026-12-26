import { expect, test } from "bun:test";
import { CaptureRequestError } from "../../src/capture/request.ts";
import { createOpenCodeCapture } from "../../src/adapters/opencode/capture.ts";
import type { PluginCtx } from "../../src/adapters/opencode/context.ts";
import {
  recordSessionModel,
  resetSessionModels,
} from "../../src/capture/session-model.ts";
import { guarded } from "../../src/core/hooks.ts";
import { createSessionContext } from "../../src/identity/session-context.ts";
import {
  configureAutoCapture,
  resetCaptureCooldowns,
  resetTurnCadenceState,
} from "../../src/runtime/capture.ts";
import { observeInference } from "../../src/telemetry/inference.ts";
import { captureEvidenceContext } from "../../src/telemetry/record.ts";
import { withHarness } from "../../src/telemetry/harness.ts";
import { summarizeHarnessActivity } from "../../src/status/harness-stats.ts";
import { captureLagLines } from "../../src/status/metrics.ts";
import { readEvidenceLog } from "../helpers/logfmt.ts";
import { withTempStore } from "../helpers/temp-store.ts";

const store = withTempStore();
const transcript = [
  {
    role: "user" as const,
    text: "Private conversation about the archive policy. ".repeat(8),
  },
];
const defaultModel = { providerID: "demo", id: "model" };
const receipt = () => readEvidenceLog().filter((x) => x.ev === "inference");

async function run(
  mode:
    | "missing"
    | "lookup"
    | "race"
    | "rejected"
    | "cancelled"
    | "success"
    | "skip",
  sid: string,
  model = defaultModel,
) {
  const cancel = new AbortController();
  let calls = 0;
  const invoke = async () => {
    calls++;
    if (mode === "race") queueMicrotask(() => cancel.abort());
    if (mode === "race" || mode === "rejected")
      throw new Error("synthetic rejection");
    if (mode === "cancelled") {
      cancel.abort();
      return "late result";
    }
    return "malformed private answer";
  };
  const options = {
    captureOptions: { "demo/model": { top_p: 0.4 } },
    captureEveryNTurns: 1,
  };
  const ctx: PluginCtx = {
    options,
    event: { async *subscribe() {} },
    generate: { text: invoke },
    session: {
      async hook() {},
      async context() {
        return mode === "skip" ? [] : transcript;
      },
      async get() {
        if (mode === "lookup") cancel.abort();
        return { model };
      },
      generate: mode === "missing" ? undefined : invoke,
    },
  };
  const identity = createSessionContext(
    {},
    { instanceDir: store.root, liveRoot: store.root },
  );
  const host = { ...createOpenCodeCapture(ctx), cancellation: cancel.signal };
  const cap = configureAutoCapture(host, options, {
    instanceDir: store.root,
    gateContext: identity.gateContext,
    guarded,
  });
  recordSessionModel(sid, model);
  try {
    if (mode === "success")
      await cap.onTurnCapture?.(sid, {
        sessionID: sid,
        input: 1,
        output: 1,
        read: 0,
        write: 0,
      });
    else await cap.onCompactCapture?.(sid, mode === "skip" ? [] : transcript);
  } finally {
    await cap.cleanup?.();
  }
  return calls;
}

test("OpenCode preflight, generation and parsing produce distinct observations", async () => {
  resetCaptureCooldowns();
  resetTurnCadenceState();
  resetSessionModels();
  try {
    await withHarness("opencode", async () => {
      for (const mode of ["missing", "lookup", "skip"] as const)
        expect(await run(mode, mode)).toBe(0);
      expect(receipt()).toHaveLength(0);
      for (const mode of ["success", "rejected", "cancelled"] as const)
        expect(await run(mode, mode)).toBe(1);
    });
    const rows = receipt();
    expect(rows).toHaveLength(6);
    expect(new Set(rows.map((r) => r.attempt)).size).toBe(3);
    expect(rows.map((r) => r.outcome)).toEqual([
      "started",
      "completed",
      "started",
      "failed",
      "started",
      "cancelled",
    ]);
    expect(
      rows.every(
        (r) =>
          r.harness === "opencode" && r.repo && r.selected === "demo/model",
      ),
    ).toBe(true);
    expect(rows.map((r) => r.trigger)).toEqual([
      "turn",
      "turn",
      "compaction",
      "compaction",
      "compaction",
      "compaction",
    ]);
    expect(JSON.stringify(rows)).not.toMatch(
      /Private conversation|malformed private answer|synthetic rejection/,
    );
    const stats = summarizeHarnessActivity(await captureLagLines(), []);
    expect(stats.total.inference).toMatchObject({
      initiated: 3,
      completed: 1,
      failed: 1,
      cancelled: 1,
      unknown: 0,
      overhead: null,
    });
    expect(
      readEvidenceLog().find((r) => r.ev === "capture_cost")?.attempt,
    ).toBe(rows[0]?.attempt);
  } finally {
    resetSessionModels();
    resetTurnCadenceState();
    resetCaptureCooldowns();
  }
});

test("a host abort winning the runtime race yields one cancelled call", async () => {
  try {
    expect(await run("race", "race")).toBe(1);
    expect(receipt().map((r) => r.outcome)).toEqual(["started", "cancelled"]);
  } finally {
    resetSessionModels();
    resetTurnCadenceState();
    resetCaptureCooldowns();
  }
});

test("credential-shaped model names are absent from dispatch and related evidence", async () => {
  const id = "gsk_0123456789abcdefABC";
  try {
    expect(
      await run("success", "secret-model", { providerID: "demo", id }),
    ).toBe(1);
    expect(receipt().map((r) => r.selected)).toEqual(["unknown", "unknown"]);
    expect(JSON.stringify(readEvidenceLog())).not.toContain(id);
  } finally {
    resetSessionModels();
    resetTurnCadenceState();
    resetCaptureCooldowns();
  }
});

test("concurrent requests keep their own attempts and an interrupted call stays unknown", async () => {
  const controller = new AbortController();
  const other = new AbortController();
  const capture = createOpenCodeCapture({
    generate: { text: async () => "[]" },
  });
  const invoke = (signal: AbortSignal) =>
    capture.generateText?.({
      signal,
      model: defaultModel,
      sessionID: "same",
      prompt: "private prompt",
    });
  const owner = captureEvidenceContext("same");
  const first = observeInference(controller.signal, "idle", "demo/one", owner);
  const second = observeInference(
    other.signal,
    "turn",
    "demo/gsk_0123456789abcdefABC",
    owner,
  );
  try {
    await invoke(controller.signal);
    await invoke(other.signal);
    const rows = receipt();
    expect(rows.map((r) => r.selected)).toEqual(["demo/one", "unknown"]);
    expect(rows.every((r) => r.sid === "same")).toBe(true);
    expect(
      summarizeHarnessActivity(await captureLagLines(), []).total.inference
        .unknown,
    ).toBe(2);
  } finally {
    other.abort(new CaptureRequestError("host_cancelled"));
    second(false, new Error("provider failed before cancellation"));
    first(true);
  }
  await invoke(controller.signal);
  expect(receipt()).toHaveLength(4);
  expect(receipt().map((r) => r.outcome)).toEqual([
    "started",
    "started",
    "failed",
    "completed",
  ]);
});
