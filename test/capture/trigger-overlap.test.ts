import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  captureCursor,
  resetCaptureCursors,
} from "../../src/capture/policy.ts";
import { guarded } from "../../src/core/hooks.ts";
import { resetState } from "../../src/core/state.ts";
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

function fixture(options: Record<string, unknown> = {}) {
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
      return messages;
    },
    async generateText({ prompt }) {
      prompts.push(prompt);
      if (prompts.length === 1) {
        started.resolve();
        await release.promise;
      }
      return "[]";
    },
    defaultModel: () => ({ providerID: "test", id: "capture" }),
  };
  const register = (source: MemoryCaptureHost) =>
    configureAutoCapture(source, options, {
      instanceDir: dir,
      guarded,
      gateContext(sid) {
        if (++bound === 2) both.resolve();
        return identity.gateContext(sid);
      },
    });
  const a = register(host);
  const cancellation = new AbortController();
  const b = register({
    ...host,
    cancellation: cancellation.signal,
    async *turnEndEvents() {},
  });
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
    if (fail) release.reject(new Error("transient fixture failure"));
    else release.resolve();
    await Promise.all([turn, idleDone.promise]);
  }
  return {
    prompts,
    overlap,
    tick,
    idle,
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
  const f = fixture({ captureSeatLimit: 0 });
  try {
    f.idle.resolve();
    await f.started.promise;
    await f.compact?.("writer", [extra, original[1]]);
    expect(f.prompts[1]).toContain("Another requirement");
  } finally {
    await f.cleanup();
  }
});
