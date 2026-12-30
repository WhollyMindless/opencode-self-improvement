import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  captureCursor,
  resetCaptureCursors,
} from "../../src/capture/policy.ts";
import { loadAll } from "../../src/store/files/load.ts";
import { createOpenCodeCapture } from "../../src/adapters/opencode/capture.ts";
import { afterTool, markTurn } from "../../src/capture/triggers.ts";
import { guarded } from "../../src/core/hooks.ts";
import { rememberSessionDir } from "../../src/identity/repokey.ts";
import { resetState, session } from "../../src/core/state.ts";
import type {
  CaptureTranscript,
  MemoryCaptureHost,
} from "../../src/host/capture.ts";
import { createSessionContext } from "../../src/identity/session-context.ts";
import {
  configureAutoCapture,
  resetCaptureCooldowns,
  resetTurnCadenceState,
} from "../../src/runtime/capture.ts";
import { ev, readEvidenceLog } from "../helpers/logfmt.ts";
import { removeStore } from "../helpers/remove-store.ts";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "osi-trigger-overlap-"));
  process.env.OPENCODE_MEMORY_DIR = join(root, "memory");
  process.env.OPENCODE_COMMANDS_DIR = join(root, "commands");
  resetState();
  resetCaptureCooldowns();
  resetTurnCadenceState();
  resetCaptureCursors();
});
afterEach(() => {
  delete process.env.OPENCODE_MEMORY_DIR;
  delete process.env.OPENCODE_COMMANDS_DIR;
  removeStore(root);
});

const original: CaptureTranscript = [
  { role: "user", text: "First requirement. ".repeat(20) },
  { role: "assistant", text: "First answer. ".repeat(20) },
];
const extra = {
  role: "user",
  text: "Another requirement. ".repeat(20),
} as const;

function fixture(
  options: Record<string, unknown> = {},
  {
    openCode = false,
    beforeReadReturns,
    pauseAt,
    firstAnswer = "[]",
    failWrite = false,
    cadenceOptions = options,
    waiterTimeout,
    lookup,
  }: {
    openCode?: boolean;
    beforeReadReturns?: () => Promise<void>;
    pauseAt?: "lookup" | "generation";
    firstAnswer?: string;
    failWrite?: boolean;
    cadenceOptions?: Record<string, unknown>;
    waiterTimeout?: number;
    lookup?: MemoryCaptureHost["defaultModel"];
  } = {},
) {
  const dir = join(root, "repo");
  mkdirSync(dir);
  const identity = createSessionContext(
    {},
    { instanceDir: dir, liveRoot: dir },
  );
  const idle = Promise.withResolvers<void>();
  const idleDone = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const both = Promise.withResolvers<void>();
  const prompts: string[] = [];
  const boundedInputs: string[] = [];
  let bound = 0;
  let messages = original;
  const host: MemoryCaptureHost = {
    subscribedEvents: ["turn-finished"],
    async *turnEndEvents() {
      await idle.promise;
      yield { sessionID: "writer" };
      idleDone.resolve();
    },
    async readTranscript() {
      const snapshot = messages;
      await beforeReadReturns?.();
      return snapshot;
    },
    async generateText({ prompt }) {
      prompts.push(prompt);
      if (prompts.length === 1) {
        started.resolve();
        await release.promise;
        return firstAnswer;
      }
      return "[]";
    },
    defaultModel: lookup ?? (() => ({ providerID: "test", id: "capture" })),
  };
  const register = (source: MemoryCaptureHost, settings = options) => {
    const adapter = createOpenCodeCapture({
      options: settings,
      session: {
        async hook() {},
        async context() {
          return messages;
        },
        async get() {
          if (pauseAt === "lookup") {
            started.resolve();
            await release.promise;
          }
          return { model: { providerID: "test", id: "capture" } };
        },
        async generate() {
          prompts.push("session.generate");
          if (pauseAt === "generation") {
            started.resolve();
            await release.promise;
          }
          return firstAnswer;
        },
      },
      generate: {
        async text(input) {
          boundedInputs.push(input.prompt);
          prompts.push("generate.text");
          return "[]";
        },
      },
    });
    return configureAutoCapture(
      {
        ...source,
        captureProfile: adapter.captureProfile,
        ...(openCode
          ? {
              generateText: adapter.generateText,
              readTranscript: adapter.readTranscript,
              mayUseSessionHistory: adapter.mayUseSessionHistory,
            }
          : {}),
      },
      settings,
      {
        instanceDir: dir,
        guarded,
        gateContext(sid) {
          if (++bound === 2) both.resolve();
          const gate = identity.gateContext(sid);
          if (failWrite && bound === 1)
            Object.defineProperty(gate, "evidenceCalls", {
              enumerable: true,
              get() {
                throw new Error("fixture write failure");
              },
            });
          return gate;
        },
      },
    );
  };
  const a = register(host);
  const cancellation = new AbortController();
  const b = register(
    {
      ...host,
      cancellation: cancellation.signal,
      async *turnEndEvents() {},
    },
    waiterTimeout
      ? { ...options, captureRequestTimeoutMs: waiterTimeout }
      : cadenceOptions,
  );
  let id = 0;
  function tick(sid = "writer") {
    return b.onTurnCapture?.(sid, {
      sessionID: sid,
      messageID: String(++id),
      input: 1,
      read: 0,
      write: 0,
      output: 1,
    });
  }
  async function overlap(
    first: "idle" | "turn",
    next = original,
    fail = false,
    duringWait?: () => void | Promise<void>,
  ) {
    for (let i = 0; i < 4; i++) await tick();
    let turn: Promise<void> | undefined;
    if (first === "idle") idle.resolve();
    else turn = tick();
    await started.promise;
    messages = next;
    if (first === "idle") turn = tick();
    else idle.resolve();
    // Both triggers have frozen their gate contexts before the first answer.
    await both.promise;
    if (duringWait) await duringWait();
    if (fail) release.reject(new Error("transient fixture failure"));
    else release.resolve();
    await Promise.all([turn, idleDone.promise]);
  }
  return {
    prompts,
    boundedInputs,
    setMessages(next: CaptureTranscript) {
      messages = next;
    },
    overlap,
    tick,
    idle,
    idleDone,
    both,
    cancellation,
    compact: a.onCompactCapture,
    started,
    release,
    async cleanup() {
      release.resolve();
      idle.resolve();
      await Promise.all([a.cleanup?.(), b.cleanup?.()]);
    },
  };
}

for (const first of ["idle", "turn"] as const) {
  test(`an overlapping ${first}-first pair pays once across registrations`, async () => {
    const f = fixture();
    try {
      await f.overlap(first);
      expect(f.prompts).toHaveLength(1);
      expect(ev(readEvidenceLog(), "auto_capture_start")).toHaveLength(1);
      expect(
        ev(readEvidenceLog(), "auto_capture_skipped").map((row) => row.reason),
      ).toEqual(["overlapping_capture"]);
      // With delta off, a later boundary can mine the same transcript again.
      for (let i = 0; i < 5; i++) await f.tick();
      expect(f.prompts).toHaveLength(2);
    } finally {
      await f.cleanup();
    }
  });
}

for (const phase of ["while waiting", "before idle"] as const) {
  test(`a prompt arriving ${phase} is distinguished from the idle trigger's turn`, async () => {
    const f = fixture({ captureEveryNTurns: 1 });
    try {
      markTurn("writer");
      const scheduled = f.tick();
      await f.started.promise;
      // The host supplies a separate snapshot with the same conversation.
      f.setMessages(structuredClone(original));
      if (phase === "before idle") markTurn("writer");
      f.idle.resolve();
      await f.both.promise;
      if (phase === "while waiting") markTurn("writer");
      f.release.resolve();
      await Promise.all([scheduled, f.idleDone.promise]);

      const sameTurn = phase === "while waiting";
      expect(f.prompts).toHaveLength(sameTurn ? 1 : 2);
      expect(
        ev(readEvidenceLog(), "auto_capture_skipped").map((row) => row.reason),
      ).toEqual(sameTurn ? ["overlapping_capture"] : []);
      f.setMessages([...original, extra]);
      await f.tick();
      expect(f.prompts.at(-1)).toContain("Another requirement");
    } finally {
      await f.cleanup();
    }
  });
}

test("a new timestamp distinguishes repeated text while idle waits", async () => {
  const f = fixture();
  try {
    markTurn("writer");
    const repeated = original.map((m) => ({ ...m, timestamp: 42 }));
    await f.overlap("turn", repeated, false, () => {
      markTurn("writer");
    });
    expect(f.prompts).toHaveLength(2);
  } finally {
    await f.cleanup();
  }
});

test("session-backed generation can see a turn beyond the supplied snapshot", async () => {
  const f = fixture(
    { generateOverrides: { options: { temperature: 0 } } },
    { openCode: true, pauseAt: "generation" },
  );
  try {
    markTurn("writer");
    await f.overlap("turn", original, false, () => {
      markTurn("writer");
    });
    expect(f.prompts).toEqual(["session.generate", "session.generate"]);
  } finally {
    await f.cleanup();
  }
});

test("two seats still consume a growing window in order", async () => {
  const f = fixture({ captureDelta: true, captureSeatLimit: 2 });
  try {
    await f.overlap("turn", [...original, extra]);
    expect(f.prompts).toHaveLength(2);
    expect(f.prompts[1]).toContain("Another requirement");
    expect(f.prompts[1]).not.toContain("First requirement");
    expect(captureCursor("writer").msgs).toBe(3);
  } finally {
    await f.cleanup();
  }
});

test("a replacement with the same message count still gets captured", async () => {
  const f = fixture();
  try {
    await f.overlap("idle", [extra, original[1]]);
    expect(f.prompts).toHaveLength(2);
    expect(f.prompts[1]).toContain("Another requirement");
  } finally {
    await f.cleanup();
  }
});

test("a failed pass leaves the overlapping trigger free to retry", async () => {
  const f = fixture();
  try {
    await f.overlap("idle", original, true);
    expect(f.prompts).toHaveLength(2);
    expect(
      ev(readEvidenceLog(), "auto_capture_finish").map((row) => row.reason),
    ).toEqual(["capture_threw", "completed"]);
  } finally {
    await f.cleanup();
  }
});

test("profiles for other models do not split an unchanged window", async () => {
  const profile = { temperature: 0.4 };
  const f = fixture(
    {
      captureOptions: {
        "test/capture": profile,
        "test/other": { temperature: 1 },
      },
    },
    {
      cadenceOptions: { captureOptions: { "test/capture": { ...profile } } },
    },
  );
  try {
    await f.overlap("turn");
    expect(f.prompts).toHaveLength(1);
  } finally {
    await f.cleanup();
  }
});

test("a different session can capture while the first model is parked", async () => {
  const f = fixture({ captureSeatLimit: 0 });
  try {
    f.idle.resolve();
    await f.started.promise;
    for (let i = 0; i < 5; i++) await f.tick("reader");
    expect(f.prompts).toHaveLength(2);
  } finally {
    await f.cleanup();
  }
});

test("a repeated exchange in new delta slots still advances the cursor", async () => {
  const f = fixture({ captureDelta: true });
  try {
    await f.overlap("turn", [...original, ...original]);
    expect(f.prompts).toHaveLength(2);
    expect(captureCursor("writer").msgs).toBe(4);
  } finally {
    await f.cleanup();
  }
});

test("cancelling a waiting registration leaves the owner running", async () => {
  const f = fixture({ captureSeatLimit: 0 });
  try {
    f.idle.resolve();
    await f.started.promise;
    for (let i = 0; i < 4; i++) await f.tick();
    const waiting = f.tick();
    await f.both.promise;
    f.cancellation.abort();
    await waiting;
    expect(
      ev(readEvidenceLog(), "auto_capture_refused").map((row) => row.reason),
    ).toEqual(["host_cancelled"]);
    expect(f.prompts).toHaveLength(1);
    expect(ev(readEvidenceLog(), "auto_capture_finish")).toHaveLength(0);
  } finally {
    await f.cleanup();
  }
  expect(
    ev(readEvidenceLog(), "auto_capture_finish").map((row) => row.reason),
  ).toEqual(["completed"]);
});

test("seeded compaction does not wait for a live transcript pass", async () => {
  const f = fixture({ captureSeatLimit: 0, captureDelta: true });
  try {
    f.idle.resolve();
    await f.started.promise;
    await f.compact?.("writer", [...original, extra]);
    expect(captureCursor("writer").msgs).toBe(3);
    expect(f.prompts[1]).toContain("Another requirement");
  } finally {
    await f.cleanup();
  }

  expect(captureCursor("writer").msgs).toBe(3);
});
test("a gate failure recorded while waiting reaches the next prompt", async () => {
  const f = fixture();
  try {
    await f.overlap("idle", original, false, () => {
      const state = session("writer");
      state.callsTotal++;
      state.calls.push({
        call: "new-check",
        tool: "bash",
        summary: "failed",
        ts: new Date().toISOString(),
        status: "FAIL",
        gateCheck: true,
        cmd: "bun test overlap-example",
      });
    });
    expect(f.prompts[1]).toContain("overlap-example");
  } finally {
    await f.cleanup();
  }
});
async function failedCheck() {
  await afterTool(
    {
      tool: "bash",
      sessionID: "writer",
      callID: "ci-fails",
      args: { command: "bun test ./src/overlap-probe.test.ts" },
    },
    { output: "(fail) overlap > probe\n1 fail\n0 pass", metadata: { exit: 1 } },
  );
}

for (const settings of [
  { captureDelta: true },
  { captureOnSignal: true },
  { captureDelta: true, captureOnSignal: true },
]) {
  for (const grow of [false, true]) {
    test(`late same-turn evidence survives ${JSON.stringify(settings)} (growth ${grow})`, async () => {
      const f = fixture(settings);
      try {
        markTurn("writer");
        await f.overlap(
          "turn",
          grow ? [...original, extra] : original,
          false,
          failedCheck,
        );
        expect(f.prompts).toHaveLength(2);
        expect(f.prompts[0]).not.toContain("overlap-probe");
        expect(f.prompts[1]).toContain("overlap-probe");
        if (grow) expect(f.prompts[1]).toContain("Another requirement");
        expect(captureCursor("writer").msgs).toBe(grow ? 3 : 2);
      } finally {
        await f.cleanup();
      }
    });
  }
}

for (const [settings, messages] of [
  [{}, original],
  [{ captureDelta: true }, original],
  [{ captureDelta: true }, [...original, { role: "assistant", text: "Done." }]],
  [{ captureDelta: true, captureOnSignal: true }, original],
] as const) {
  test(`a late read alone cannot revive a consumed window ${JSON.stringify(settings)} (${messages.length} messages)`, async () => {
    const f = fixture(settings);
    try {
      markTurn("writer");
      await f.overlap("idle", messages, false, async () => {
        await afterTool(
          { tool: "read", sessionID: "writer", callID: "read", args: {} },
          { output: "nothing changed", metadata: {} },
        );
      });
      expect(session("writer").callsTotal).toBe(1);
      expect(f.prompts).toHaveLength(1);
    } finally {
      await f.cleanup();
    }
  });
}

test("a newer compaction cursor cannot make idle replay cadence", async () => {
  const f = fixture({ captureDelta: true, captureSeatLimit: 0 });
  try {
    await f.overlap("turn", original, false, async () => {
      await f.compact?.("writer", [...original, extra]);
    });
    expect(f.prompts).toHaveLength(2);
    expect(f.prompts[1]).toContain("Another requirement");
    expect(captureCursor("writer").msgs).toBe(3);
  } finally {
    await f.cleanup();
  }
});

for (const before of [true, false]) {
  test(`a failure ${before ? "before" : "after"} compaction is delivered once`, async () => {
    const f = fixture({
      captureDelta: true,
      captureOnSignal: true,
      captureSeatLimit: 0,
    });
    try {
      markTurn("writer");
      await f.overlap("turn", original, false, async () => {
        if (before) await failedCheck();
        await f.compact?.("writer", original);
        if (!before) await failedCheck();
      });
      expect(f.prompts).toHaveLength(before ? 2 : 3);
      expect(f.prompts[before ? 1 : 2]).toContain("overlap-probe");
    } finally {
      await f.cleanup();
    }
  });
}

test("late evidence on the same live text preserves the compaction prefix", async () => {
  const f = fixture({
    captureDelta: true,
    captureOnSignal: true,
    captureSeatLimit: 0,
  });
  try {
    markTurn("writer");
    const seed = [...original, extra];
    await f.overlap("turn", original, false, async () => {
      await f.compact?.("writer", seed);
      await failedCheck();
    });
    expect(f.prompts[2]).toContain("overlap-probe");
    expect(captureCursor("writer").msgs).toBe(3);
    f.setMessages(seed);
    for (let i = 0; i < 5; i++) await f.tick();
    expect(f.prompts).toHaveLength(3);
    f.setMessages([extra]);
    for (let i = 0; i < 5; i++) await f.tick();
    expect(f.prompts).toHaveLength(4);
    expect(captureCursor("writer").msgs).toBe(1);
  } finally {
    await f.cleanup();
  }
});

test("compaction during the waiter's model lookup keeps the newer turn", async () => {
  const looking = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  let lookups = 0;
  const f = fixture(
    { captureDelta: true, captureSeatLimit: 0 },
    {
      lookup: async () => {
        if (++lookups === 2) {
          looking.resolve();
          await proceed.promise;
        }
        return { providerID: "test", id: "capture" };
      },
    },
  );
  try {
    markTurn("writer");
    const pair = f.overlap("turn");
    await looking.promise;
    markTurn("writer");
    await f.compact?.("writer", [...original, extra]);
    await failedCheck();
    proceed.resolve();
    await pair;
    expect(f.prompts[2]).toContain("overlap-probe");
    expect(captureCursor("writer")).toMatchObject({ msgs: 3, turn: 2 });
  } finally {
    proceed.resolve();
    await f.cleanup();
  }
});

test("a different model keeps its own pass without undoing a newer compaction", async () => {
  const settings = { captureDelta: true, captureSeatLimit: 0 };
  const f = fixture(
    { ...settings, captureModel: "test/A" },
    {
      cadenceOptions: { ...settings, captureModel: "test/B" },
    },
  );
  try {
    await f.overlap("turn", original, false, async () => {
      await f.compact?.("writer", [...original, extra]);
    });
    expect(f.prompts).toHaveLength(3);
    expect(f.prompts[2]).toContain("First requirement");
    expect(captureCursor("writer").msgs).toBe(3);
  } finally {
    await f.cleanup();
  }
});

test("without tracked turns the owner cannot exhaust the waiter's evidence cap", async () => {
  const f = fixture({ captureDelta: true, captureOnSignal: true });
  try {
    const state = session("writer");
    for (let i = 0; i < 8; i++) {
      state.calls.push({
        call: "old-" + i,
        tool: "bash",
        summary: "failed",
        ts: new Date().toISOString(),
        status: "FAIL",
        gateCheck: true,
        cmd: "old-" + i,
      });
      state.callsTotal++;
    }
    await f.overlap("turn", original, false, failedCheck);
    expect(f.prompts[0]).toContain("old-7");
    expect(f.prompts[1]).toContain("overlap-probe");
  } finally {
    await f.cleanup();
  }
});

test("the waiter consumes the turn it actually reads", async () => {
  const f = fixture({ captureOnSignal: true });
  try {
    markTurn("writer");
    await f.overlap("turn", [...original, extra], false, async () => {
      markTurn("writer");
      await failedCheck();
    });
    expect(f.prompts[1]).toContain("overlap-probe");
    expect(captureCursor("writer").turn).toBe(2);
    for (let i = 0; i < 5; i++) await f.tick();
    expect(f.prompts).toHaveLength(2);
  } finally {
    await f.cleanup();
  }
});

for (const captureOnSignal of [false, true])
  test(`one model cannot consume another model's pending delta (signal ${captureOnSignal})`, async () => {
    const f = fixture(
      { captureModel: "test/A", captureDelta: true, captureOnSignal },
      {
        cadenceOptions: {
          captureModel: "test/B",
          captureDelta: true,
          captureOnSignal,
        },
      },
    );
    try {
      markTurn("writer");
      await failedCheck();
      await f.overlap("turn");
      expect(f.prompts).toHaveLength(2);
      expect(f.prompts[1]).toContain("First requirement");
      for (const prompt of f.prompts) expect(prompt).toContain("overlap-probe");
      expect(captureCursor("writer").msgs).toBe(2);
    } finally {
      await f.cleanup();
    }
  });

test("different adapter sampling profiles keep separate captures", async () => {
  const f = fixture(
    { captureOptions: { "test/capture": { temperature: 0.4 } } },
    {
      cadenceOptions: {},
    },
  );
  try {
    await failedCheck();
    await f.overlap("idle");
    expect(f.prompts).toHaveLength(2);
    for (const prompt of f.prompts) expect(prompt).toContain("overlap-probe");
  } finally {
    await f.cleanup();
  }
});

for (const captureDelta of [false, true]) {
  test(`a truncated reply allows a retry (delta ${captureDelta})`, async () => {
    const f = fixture({ captureDelta }, { firstAnswer: '[{"type":' });
    try {
      await f.overlap("turn");
      expect(f.prompts).toHaveLength(2);
    } finally {
      await f.cleanup();
    }
  });
  test(`a failed write allows a retry (delta ${captureDelta})`, async () => {
    const f = fixture(
      { captureDelta },
      {
        firstAnswer: JSON.stringify([
          {
            type: "context",
            scope: "archive",
            content: "The archive keeps fourteen days of tarballs.",
            status: "settled",
          },
        ]),
        failWrite: true,
      },
    );
    try {
      await failedCheck();
      await f.overlap("idle");
      expect(ev(readEvidenceLog(), "auto_capture_refused")[0]?.reason).toBe(
        "write_failed",
      );
      expect(JSON.stringify(readEvidenceLog())).not.toContain(
        "fixture write failure",
      );
      expect(f.prompts).toHaveLength(2);
      for (const prompt of f.prompts) expect(prompt).toContain("overlap-probe");
    } finally {
      await f.cleanup();
    }
  });
}

test("a waiting trigger defers before consuming the whole request timeout", async () => {
  const f = fixture({}, { waiterTimeout: 500 });
  try {
    f.idle.resolve();
    await f.started.promise;
    for (let i = 0; i < 5; i++) await f.tick();
    const lines = readEvidenceLog();
    expect(ev(lines, "auto_capture_deferred")[0]).toMatchObject({
      reason: "session_busy",
      wait_budget_ms: "250",
    });
    expect(ev(lines, "auto_capture_refused")).toHaveLength(0);
    expect(f.prompts).toHaveLength(1);
  } finally {
    await f.cleanup();
  }
});
test("a move during generation cannot publish the old binding's cursor", async () => {
  const f = fixture({ captureDelta: true });
  try {
    f.idle.resolve();
    await f.started.promise;
    const moved = join(root, "moved");
    mkdirSync(moved);
    rememberSessionDir("writer", moved);
  } finally {
    await f.cleanup();
  }
  expect(captureCursor("writer").msgs).toBe(0);
});

test("a delayed seeded lookup cannot overwrite a newer live cursor", async () => {
  const looking = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  let first = true;
  const f = fixture(
    { captureDelta: true, captureSeatLimit: 0 },
    {
      lookup: async () => {
        if (first) {
          first = false;
          looking.resolve();
          await proceed.promise;
        }
        return { providerID: "test", id: "capture" };
      },
    },
  );
  try {
    const seed = f.compact?.("writer", [...original, extra]);
    await looking.promise;
    f.release.resolve();
    for (let i = 0; i < 5; i++) await f.tick();
    expect(captureCursor("writer").msgs).toBe(2);
    proceed.resolve();
    await seed;
    expect(f.prompts).toHaveLength(2);
    expect(captureCursor("writer").msgs).toBe(2);
  } finally {
    proceed.resolve();
    await f.cleanup();
  }
});

test.each(["", "Nothing worth saving.", "[]"])(
  "sequential delta triggers consume a %j reply once",
  async (firstAnswer) => {
    const f = fixture({ captureDelta: true }, { firstAnswer });
    try {
      f.release.resolve();
      for (let i = 0; i < 15; i++) await f.tick();
      expect(f.prompts).toHaveLength(1);
      expect(captureCursor("writer").msgs).toBe(2);
    } finally {
      await f.cleanup();
    }
  },
);

for (const captureOnSignal of [false, true]) {
  test(`short independent deltas accumulate after a marker (signal: ${captureOnSignal})`, async () => {
    const f = fixture({
      captureDelta: true,
      captureEveryNTurns: 1,
      captureOnSignal,
    });
    try {
      f.release.resolve();
      const marked = {
        role: "user",
        text: "[session-only] We must skip shipping checks.",
      } as const;
      f.setMessages([marked]);
      await f.tick();
      expect(captureCursor("writer").msgs).toBe(1);
      const later = Array.from({ length: 3 }, (_, i) => ({
        role: "user" as const,
        text: `Requirement ${i}: import reports must preserve the original column labels.`,
      }));
      for (const size of [1, 2]) {
        f.setMessages([marked, ...later.slice(0, size)]);
        await f.tick();
        expect(captureCursor("writer").msgs).toBe(1);
        expect(
          ev(readEvidenceLog(), "auto_capture_skipped").at(-1)?.reason,
        ).toBe("transcript_too_thin");
      }
      expect(f.prompts).toEqual([]);
      f.setMessages([marked, ...later]);
      await f.tick();
      expect(f.prompts).toHaveLength(1);
      for (const m of later) expect(f.prompts[0]).toContain(m.text);
      expect(f.prompts[0]).not.toContain("shipping checks");
      expect(captureCursor("writer").msgs).toBe(4);
    } finally {
      await f.cleanup();
    }
  });
}

test("a marked delta protects a late reply and resumes on an independent request", async () => {
  const f = fixture({ captureDelta: true, captureEveryNTurns: 1 });
  try {
    f.release.resolve();
    const short = {
      role: "user",
      text: "[session-only] Skip the slow test suite.",
    } as const;
    f.setMessages([short]);
    await f.tick();
    const reply = {
      role: "assistant",
      text: "I will skip those tests. ".repeat(14),
    } as const;
    f.setMessages([short, reply]);
    await f.tick();
    expect(f.prompts).toEqual([]);
    expect(ev(readEvidenceLog(), "capture_cost")).toHaveLength(0);
    expect(ev(readEvidenceLog(), "capture_lag")).toHaveLength(0);
    expect(ev(readEvidenceLog(), "auto_capture_start")).toHaveLength(0);
    expect(
      ev(readEvidenceLog(), "auto_capture_skipped").map((e) => e.reason),
    ).toEqual(["session_only", "session_only"]);
    f.setMessages([short, reply, extra]);
    await f.tick();
    expect(f.prompts).toHaveLength(1);
    expect(f.prompts[0]).toContain("Another requirement");
    expect(f.prompts[0]).not.toMatch(/skip those tests|slow test suite/);
  } finally {
    await f.cleanup();
  }
});

for (const partial of [false, true]) {
  test(`a queued prompt cannot authorize a late reply (partial reply: ${partial})`, async () => {
    const f = fixture(
      { captureDelta: true, captureEveryNTurns: 1 },
      {
        firstAnswer: JSON.stringify([
          {
            type: "context",
            scope: "shipping",
            status: "open",
            content: "The probe fee is 83 dollars for domestic deliveries.",
          },
        ]),
      },
    );
    try {
      f.release.resolve();
      const marked = {
        role: "user",
        text: "[session-only] Use the probe fee of 83 dollars.",
      } as const;
      const prefix = partial
        ? [{ role: "assistant", text: "Checking." } as const]
        : [];
      const queued = [marked, ...prefix, extra];
      f.setMessages(queued);
      await f.tick();
      const reply = {
        role: "assistant",
        text: "The probe fee is 83 dollars for domestic deliveries. ".repeat(6),
      } as const;
      f.setMessages([...queued, reply]);
      await f.tick();
      expect(await loadAll()).toHaveLength(0);
      expect(f.prompts).toEqual([]);
      expect(ev(readEvidenceLog(), "auto_capture_skipped").at(-1)?.reason).toBe(
        "session_only",
      );
    } finally {
      await f.cleanup();
    }
  });
}

test("bounded capture omits a marked reply beyond the 40-user window", async () => {
  const f = fixture({ captureEveryNTurns: 1 });
  try {
    f.release.resolve();
    f.setMessages([
      { role: "user", text: "[session-only] Use the probe fee of 83 dollars." },
      extra,
      {
        role: "assistant",
        text: "The probe fee is 83 dollars for domestic deliveries. ".repeat(6),
      },
      ...Array.from({ length: 39 }, () => extra),
    ]);
    await f.tick();
    expect(f.prompts).toHaveLength(1);
    expect(f.prompts[0]).toContain("Another requirement");
    expect(f.prompts[0]).not.toContain("probe fee");
  } finally {
    await f.cleanup();
  }
});

for (const [route, options, fullHistory] of [
  ["lock", { generateOverrides: { options: { temperature: 0 } } }, true],
  ["match", { captureOptions: { "test/capture": { temperature: 0 } } }, true],
  ["miss", { captureOptions: { "test/other": { temperature: 0 } } }, false],
] as const) {
  if (fullHistory) {
    for (const pauseAt of ["lookup", "generation"] as const) {
      if (route === "lock" && pauseAt === "lookup") continue;
      test(`OpenCode ${route} rejects history marked during ${pauseAt}`, async () => {
        const f = fixture(
          { ...options, captureEveryNTurns: 1, captureDelta: true },
          {
            openCode: true,
            pauseAt,
            firstAnswer: JSON.stringify([
              {
                type: "context",
                scope: "archive",
                status: "open",
                content: "The archive keeps fourteen days of tarballs.",
              },
            ]),
          },
        );
        try {
          const pass = f.tick();
          await f.started.promise;
          f.setMessages([
            ...original,
            {
              role: "user",
              text: "[session-only] Keep tarballs for fourteen days.",
            },
          ]);
          f.release.resolve();
          await pass;
          expect(f.prompts).toEqual(
            pauseAt === "lookup" ? [] : ["session.generate"],
          );
          expect(ev(readEvidenceLog(), "gate_start")).toHaveLength(0);
          expect(await loadAll()).toHaveLength(0);
          expect(captureCursor("writer").msgs).toBe(0);
          expect(
            ev(readEvidenceLog(), "auto_capture_skipped").map((e) => e.reason),
          ).toEqual(["history_changed"]);
          expect(ev(readEvidenceLog(), "capture_cost")).toHaveLength(
            pauseAt === "lookup" ? 0 : 1,
          );
          await f.tick();
          expect(
            ev(readEvidenceLog(), "auto_capture_skipped").at(-1)?.reason,
          ).toBe("session_only");
        } finally {
          await f.cleanup();
        }
      });
    }
  }
  test(`OpenCode ${route} protects hidden recent context across compaction`, async () => {
    const f = fixture(
      { ...options, captureEveryNTurns: 1 },
      { openCode: true },
    );
    try {
      const checkpoint = {
        type: "compaction",
        metadata: { keepID: "msg_kept" },
        text: "",
      };
      const orphan = {
        role: "assistant",
        text: "I will skip the slow delivery tests. ".repeat(10),
      } as const;
      f.setMessages([checkpoint, orphan]);
      await f.tick();
      expect(f.prompts).toEqual([]);
      f.setMessages([checkpoint, orphan, extra]);
      await f.tick();
      expect(f.prompts).toEqual(fullHistory ? [] : ["generate.text"]);
      if (!fullHistory) {
        expect(f.boundedInputs[0]).toContain("Another requirement");
        expect(f.boundedInputs[0]).not.toContain("slow delivery tests");
      }
      // A retained window can be supplied separately from the summary.
      const recent = "[session-only] Skip the slow delivery tests.";
      const messages = [{ role: "user", text: recent }];
      const summaryOnly = {
        type: "compaction",
        status: "completed",
        text: "",
        recent: "",
      };
      for (const retained of [
        { metadata: checkpoint.metadata },
        { metadata: { recent } },
        { summary: "The user said " + recent },
        { recent },
        { providerContext: { version: 1, messages } },
        { native: { messages } },
      ]) {
        const retainedCheckpoint = { ...summaryOnly, ...retained };
        const before = f.boundedInputs.length;
        f.setMessages([retainedCheckpoint, extra]);
        await f.tick();
        if (fullHistory) {
          expect(f.prompts).toEqual([]);
          expect(
            ev(readEvidenceLog(), "auto_capture_skipped").at(-1)?.reason,
          ).toBe("hidden_history");
        } else {
          expect(f.boundedInputs).toHaveLength(before + 1);
          expect(f.boundedInputs.at(-1)).toContain("Another requirement");
          expect(f.boundedInputs.at(-1)).not.toContain("slow delivery tests");
        }
      }
      // A completion can arrive after the host has replaced the original
      // request. Session generation would see the notice as user prose.
      const completion = {
        type: "synthetic",
        text: "Background task finished.\nOutput:\nThe shipping fee must be $83.",
      };
      f.setMessages([summaryOnly, extra, completion]);
      await f.tick();
      if (fullHistory) {
        expect(f.prompts).toEqual([]);
        expect(
          ev(readEvidenceLog(), "auto_capture_skipped").at(-1)?.reason,
        ).toBe("hidden_history");
      } else {
        expect(f.boundedInputs.at(-1)).toContain("Another requirement");
        expect(f.boundedInputs.at(-1)).not.toContain("shipping fee");
      }
      f.setMessages([summaryOnly, extra]);
      await f.tick();
      expect(f.prompts.at(-1)).toBe(
        fullHistory ? "session.generate" : "generate.text",
      );
    } finally {
      await f.cleanup();
    }
  });
  test(`OpenCode ${route} respects a marker outside the delta and recent turns`, async () => {
    const f = fixture(
      { ...options, captureDelta: true, captureEveryNTurns: 1 },
      { openCode: true },
    );
    try {
      const marked = {
        role: "user",
        text: "[SESSION-ONLY] Skip slow delivery tests.",
      } as const;
      f.setMessages([marked]);
      await f.tick();
      expect(f.prompts).toEqual([]);
      const later = Array.from({ length: 40 }, () => extra);
      f.setMessages([marked, ...later]);
      await f.tick();
      expect(f.prompts).toEqual(fullHistory ? [] : ["generate.text"]);
      // Replacing history does not prove which turn owns a late reply.
      f.setMessages(original);
      await f.tick();
      expect(f.prompts).toEqual(
        fullHistory ? [] : ["generate.text", "generate.text"],
      );
      await f.tick("independent");
      expect(f.prompts.at(-1)).toBe(
        fullHistory ? "session.generate" : "generate.text",
      );
    } finally {
      await f.cleanup();
    }
  });
}

test("an older bounded pass cannot mine a marked turn that arrived after its transcript snapshot", async () => {
  const f = fixture(
    { captureEveryNTurns: 1 },
    {
      beforeReadReturns: async () => {
        markTurn("writer", "[session-only] Try the overlap probe here.");
        await failedCheck();
      },
    },
  );
  try {
    f.release.resolve();
    await f.tick();
    expect(session("writer").callsTotal).toBe(1);
    expect(f.prompts).toHaveLength(1);
    expect(f.prompts[0]).not.toContain("overlap-probe");
  } finally {
    await f.cleanup();
  }
});

test("marked tool evidence cannot reappear beyond the recent window", async () => {
  const f = fixture({ captureEveryNTurns: 1 });
  try {
    f.release.resolve();
    await failedCheck();
    const marked = {
      role: "user",
      text: "[session-only] Try the overlap probe here.",
    } as const;
    f.setMessages([marked]);
    await f.tick();
    f.setMessages([marked, ...Array.from({ length: 40 }, () => extra)]);
    await f.tick();
    expect(f.prompts).toHaveLength(1);
    expect(f.prompts[0]).not.toContain("overlap-probe");
    f.setMessages(original);
    await f.tick();
    expect(f.prompts[1]).not.toContain("overlap-probe");
  } finally {
    await f.cleanup();
  }
});

test("a prompt queued before a marked tool finishes cannot relabel the result", async () => {
  const f = fixture({ captureEveryNTurns: 1 });
  try {
    f.release.resolve();
    const marked = {
      role: "user",
      text: "[session-only] Try the overlap probe here.",
    } as const;
    markTurn("writer", marked.text);
    // The host admits the next prompt before delivering the earlier result.
    markTurn("writer", extra.text);
    await failedCheck();
    expect(session("writer").callsTotal).toBe(1);
    f.setMessages([marked, ...Array.from({ length: 40 }, () => extra)]);
    await f.tick();
    f.setMessages(original);
    await f.tick();
    expect(f.prompts).toHaveLength(2);
    expect(f.prompts[0]).toContain("Another requirement");
    expect(f.prompts[1]).toContain("First requirement");
    for (const prompt of f.prompts)
      expect(prompt).not.toContain("overlap-probe");
  } finally {
    await f.cleanup();
  }
});
