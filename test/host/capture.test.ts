import { expect, spyOn, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  configureAutoCapture,
  resetCaptureCooldowns,
} from "../../src/runtime/capture.ts";
import { resetCaptureCursors } from "../../src/capture/policy.ts";
import { guarded } from "../../src/core/hooks.ts";
import { session } from "../../src/core/state.ts";
import type {
  CaptureTranscript,
  MemoryCaptureHost,
} from "../../src/host/capture.ts";
import { createSessionContext } from "../../src/identity/session-context.ts";
import { loadAll } from "../../src/store/files/load.ts";
import { isVisibleTo } from "../../src/store/model/visibility.ts";
import { readerFromSid } from "../../src/store/model/visibility.ts";
import { withTempStore } from "../harness.ts";
import { readEvidenceLog } from "../helpers/logfmt.ts";

const store = withTempStore({ prefix: "osi-normalized-capture-" });
const FACT = "The nightly archive job keeps fourteen days of tarballs.";
const transcript: CaptureTranscript = [
  {
    role: "user",
    text: "We finished the archive change. Remember that the nightly archive job keeps fourteen days of tarballs. The batch importer respects the staging rate limit per key, which matters while wiring the importer tooling.",
  },
  {
    role: "assistant",
    text: "The archive policy has been verified and the importer will respect the staging limit.",
  },
];

function fixture({
  grounded = true,
  defaultModelSource,
  answer = Promise.resolve(
    JSON.stringify([
      { type: "context", scope: "batch", content: FACT, status: "settled" },
    ]),
  ),
  options = {},
}: {
  grounded?: boolean;
  defaultModelSource?: MemoryCaptureHost["defaultModelSource"];
  answer?: Promise<string>;
  options?: Record<string, unknown>;
} = {}) {
  resetCaptureCooldowns();
  resetCaptureCursors();
  const dir = join(store.root, "project");
  mkdirSync(dir);
  const identity = createSessionContext(
    {},
    { instanceDir: dir, liveRoot: dir },
  );
  const started = Promise.withResolvers<void>();
  const completed = Promise.withResolvers<void>();
  const requested = Promise.withResolvers<void>();
  const calls: Array<{
    model: unknown;
    prompt: string;
    options?: unknown;
  }> = [];
  const host: MemoryCaptureHost = {
    subscribedEvents: ["turn-finished"],
    async *turnEndEvents() {
      try {
        await started.promise;
        yield { sessionID: "writer" };
      } finally {
        completed.resolve();
      }
    },
    async readTranscript(sid) {
      expect(sid).toBe("writer");
      return transcript;
    },
    async generateText(input) {
      calls.push(input);
      requested.resolve();
      return answer;
    },
    defaultModelSource,
    defaultModel: () => ({ providerID: "fixture", id: "capture" }),
  };
  session("writer").sawEngagement = grounded;
  const capture = configureAutoCapture(host, options, {
    instanceDir: dir,
    gateContext: identity.gateContext,
    guarded,
  });
  return { capture, calls, started, completed, requested, dir };
}

test("a normalized host captures through shared gates into the same project store", async () => {
  const f = fixture();
  try {
    f.started.resolve();
    await f.completed.promise;
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]!.model).toEqual({ providerID: "fixture", id: "capture" });
    expect(
      readEvidenceLog().find((l) => l.ev === "auto_capture_start"),
    ).toMatchObject({
      model: "fixture/capture",
      model_source: "host_resolved",
    });
    expect(f.calls[0]!.prompt).toInclude(FACT.slice(4));
    const rows = await loadAll();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.content).toBe(FACT);
    expect(rows[0]!.tags).toContain("auto-capture");
    const peer = createSessionContext(
      {},
      { instanceDir: f.dir, liveRoot: f.dir },
    );
    await peer.bindSessionIdentity("peer-harness-session");
    expect(isVisibleTo(rows[0]!, readerFromSid("peer-harness-session"))).toBe(
      true,
    );
    const otherDir = join(store.root, "other");
    mkdirSync(otherDir);
    const other = createSessionContext(
      {},
      { instanceDir: otherDir, liveRoot: otherDir },
    );
    await other.bindSessionIdentity("other-project");
    expect(isVisibleTo(rows[0]!, readerFromSid("other-project"))).toBe(false);
  } finally {
    await f.capture.cleanup?.();
  }
});

test("a host can resolve its bound session through the defaultModel port", async () => {
  const f = fixture({ defaultModelSource: "session" });
  try {
    f.started.resolve();
    await f.completed.promise;
    expect(f.calls).toHaveLength(1);
    const start = readEvidenceLog().find((l) => l.ev === "auto_capture_start");
    expect(start?.model_source).toBe("session");
    expect(start?.default_reason).toBeUndefined();
  } finally {
    await f.capture.cleanup?.();
  }
});

// The generateOverrides policy lives in core: the runtime parses the knob
// once at setup and rides the semantic options block on every capture call
// when a valid lock exists on the omitted route. These pins are the host
// side of that contract — the opencode adapter's wire translation is pinned
// in test/adapters/.
test("a valid generateOverrides lock rides the capture call as semantic options", async () => {
  const f = fixture({
    options: {
      generateOverrides: {
        options: { temperature: 0, reasoning_effort: "none" },
      },
    },
  });
  try {
    f.started.resolve();
    await f.completed.promise;
    expect(f.calls).toHaveLength(1);
    // The semantic block, not the wire shape: temp + thinking "off", with
    // no temperature/reasoning_effort field anywhere in it.
    expect(f.calls[0]!.options).toEqual({ temp: 0, thinking: "off" });
  } finally {
    await f.capture.cleanup?.();
  }
});

test("no knob leaves the semantic options block off the capture call", async () => {
  const f = fixture();
  try {
    f.started.resolve();
    await f.completed.promise;
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]!.options).toBeUndefined();
  } finally {
    await f.capture.cleanup?.();
  }
});

test("an explicit captureModel skips the knob: no options block even with a lock", async () => {
  const f = fixture({
    options: {
      captureModel: "fixture/capture",
      generateOverrides: {
        options: { temperature: 0, reasoning_effort: "none" },
      },
    },
  });
  try {
    f.started.resolve();
    await f.completed.promise;
    expect(f.calls).toHaveLength(1);
    const start = readEvidenceLog().find((l) => l.ev === "auto_capture_start");
    expect(start?.model_source).toBe("explicit");
    expect(start?.default_reason).toBeUndefined();
    expect(f.calls[0]!.options).toBeUndefined();
  } finally {
    await f.capture.cleanup?.();
  }
});

test("a malformed knob warns once at setup and rides no options", async () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  let f: ReturnType<typeof fixture> | undefined;
  try {
    f = fixture({ options: { generateOverrides: "nope" } });
    f.started.resolve();
    await f.completed.promise;
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]!.options).toBeUndefined();
    expect(
      warn.mock.calls.filter(([message]) =>
        String(message).includes("generate sampling rewrite is off"),
      ),
    ).toHaveLength(1);
  } finally {
    warn.mockRestore();
    await f?.capture.cleanup?.();
  }
});

test("a degenerate zero-field knob warns once at setup and rides no options", async () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  let f: ReturnType<typeof fixture> | undefined;
  try {
    f = fixture({ options: { generateOverrides: { options: {} } } });
    f.started.resolve();
    await f.completed.promise;
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]!.options).toBeUndefined();
    expect(
      warn.mock.calls.filter(([message]) =>
        String(message).includes("generate sampling rewrite is off"),
      ),
    ).toHaveLength(1);
  } finally {
    warn.mockRestore();
    await f?.capture.cleanup?.();
  }
});

test("a normalized host cannot bypass behavior grounding", async () => {
  const f = fixture({ grounded: false });
  try {
    f.started.resolve();
    await f.completed.promise;
    expect(f.calls).toHaveLength(1);
    expect(await loadAll()).toEqual([]);
  } finally {
    await f.capture.cleanup?.();
  }
});

test("cleanup joins an unanswered normalized generation and rejects later compaction", async () => {
  const answer = Promise.withResolvers<string>();
  const f = fixture({ answer: answer.promise });
  try {
    f.started.resolve();
    await f.requested.promise;
    const disposed = f.capture.cleanup?.();
    answer.resolve(
      JSON.stringify([
        { type: "context", scope: "batch", content: FACT, status: "settled" },
      ]),
    );
    await disposed;
    await f.completed.promise;
    f.capture.onCompactCapture?.("writer", transcript);
    expect(f.calls).toHaveLength(1);
    expect((await loadAll()).map((row) => row.content)).toEqual([FACT]);
  } finally {
    answer.resolve("[]");
    await f.capture.cleanup?.();
  }
});
