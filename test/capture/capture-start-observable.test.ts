// Pins the plugin-side contract for a capture pass's evidence lines: the start
// receipt, the deliberate-skip line, and the disposal flush. These tests stub
// the event bus and assert the lines the plugin writes; whether the host lets a
// pass finish (delivery) is exercised by the flaky e2e capture test, not here.
//
// The contract:
//   `auto_capture_start` is written synchronously AFTER the context read and
//     every skip decision. It records admission to adapter preparation before
//     the SDK call is guaranteed. A pass disposed during the
//     context read returns at its abort check and leaves no trace (the teardown
//     contract), so this line is never written before the context read.
//   `auto_capture_skipped` is written when a turn deliberately skips (no signal,
//     thin transcript); no start line is written, because a skip is not a cut.
//   `auto_capture_dispose` is written at disposal when an armed instance observed
//     no turn-end event and started no pass. It is predictive, not observed on a
//     released host, and an idle restart between turns produces it too.
//
// The states a reader distinguishes from the evidence log:
//   ran to a verdict              -> auto_capture_start + capture_cost/capture_lag
//   deliberately skipped          -> auto_capture_skipped, no start line
//   admitted, no verdict          -> auto_capture_start, no capture_cost
//   disposed, no turn-end seen    -> auto_capture_dispose, no start line
//   arrived, never started        -> auto_capture_seen discard=none, no start,
//                                    no skip (pinned in capture-arrival-receipt)
//
// NOT covered by the start receipt — a pass cut BEFORE it (during the context
// read or the awaited known-rows read) writes no pass line, so the receipt
// trades that band for not misreporting a healthy skip as a cut; it is not
// full coverage. The band has a name from the other side: `auto_capture_seen`,
// the arrival receipt at the dispatch head, makes the same stretch "arrived,
// never started", pinned in `test/capture/capture-arrival-receipt.test.ts`.
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evidenceDir } from "../../src/core/config/paths.ts";
import { resetState } from "../../src/core/state.ts";
import * as time from "../../src/core/time.ts";
import { setRepoScope } from "../../src/identity/repokey.ts";
import { resetCaptureCooldowns } from "../../src/index.ts";
import { captureHealth } from "../../src/status/metrics.ts";
import { captureLines } from "../../src/status/report.ts";
import * as evidence from "../../src/telemetry/record.ts";
import {
  captureEvidenceContext,
  droppedEvidenceWrites,
  recordSync,
} from "../../src/telemetry/record.ts";
import { type LoadedPlugin, loadPlugin } from "../harness.ts";
import { readEvidenceLog } from "../helpers/logfmt.ts";
import { removeStore } from "../helpers/remove-store.ts";
import { waitFor } from "../helpers/wait-for.ts";

let root: string;
let plugin: LoadedPlugin | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "osi-start-"));
  process.env.OPENCODE_MEMORY_DIR = join(root, "memory");
  process.env.OPENCODE_COMMANDS_DIR = join(root, "commands");
  mkdirSync(join(root, "repo"), { recursive: true });
  resetState();
  resetCaptureCooldowns();
  setRepoScope(null);
});

afterEach(async () => {
  await plugin?.cleanup();
  plugin = undefined;
  resetState();
  resetCaptureCooldowns();
  setRepoScope(null);
  delete process.env.OPENCODE_MEMORY_DIR;
  delete process.env.OPENCODE_COMMANDS_DIR;
  removeStore(root);
});

/** The raw evidence lines, as `captureHealth` reads them. */
function rawLines(): string[] {
  const file = join(evidenceDir(), `${time.dateStr()}.logfmt`);
  return existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .filter((l) => l.trim() !== "")
    : [];
}

/** A generate call the test holds open, then releases. */
function parked(): { promise: Promise<void>; release: () => void } {
  const box = { promise: Promise.resolve(), release: () => {} };
  box.promise = new Promise<void>((resolve) => {
    box.release = resolve;
  });
  return box;
}

// A context thick enough to mine (>=200 chars) so the idle pass reaches the
// model instead of skipping on a thin transcript — the pass must be cut AT the
// model call to reproduce the lost-pass signature, not skipped before it.
function thickMessages(): unknown[] {
  return [
    {
      role: "user",
      content:
        "We finished the archive change. Remember that the nightly archive job keeps fourteen " +
        "days of tarballs, and the batch importer respects the staging rate limit of 120 " +
        "requests per minute per key as of October 2026, which matters for the importer.",
    },
    {
      role: "assistant",
      content:
        "Got it: fourteen days of tarballs in the nightly archive, and I will respect the " +
        "120 requests per minute staging limit while wiring the batch importer tooling.",
    },
  ];
}

test("a pass cut at the model call records auto_capture_start and no capture_cost", async () => {
  const loaded = await loadPlugin(root, {
    autoCapture: true,
    captureModel: "fake/model",
  });
  plugin = loaded;
  const sid = "ses-start-cut";
  loaded.capture.context.messages = thickMessages();
  const park = parked();
  loaded.capture.generate.park = park.promise;
  loaded.capture.generate.response = JSON.stringify([
    { type: "context", scope: "batch", content: "unused" },
  ]);
  await waitFor(() => loaded.capture.events.subscribeCalls === 2);
  loaded.capture.events.push({
    type: "session.execution.succeeded",
    data: { sessionID: sid },
  });
  // The pass is now parked INSIDE generate.text: it began, but cannot reach
  // capture_cost — exactly the state the host leaves on a fast-exiting run.
  await waitFor(() => loaded.capture.generate.calls.length === 1);

  const ev = readEvidenceLog();
  const start = ev.find((l) => l.ev === "auto_capture_start" && l.sid === sid);
  // The receipt is the only trace a cut pass leaves, so it must be present.
  expect(start).toBeDefined();
  expect(String(start?.trigger)).toBe("idle");
  // The pass really was cut before its verdict: no completion receipt exists.
  expect(ev.some((l) => l.ev === "capture_cost")).toBe(false);
  park.release();
});

test("a deliberately skipped turn records no start line and is not reported as a cut", async () => {
  const loaded = await loadPlugin(root, {
    autoCapture: true,
    captureModel: "fake/model",
  });
  plugin = loaded;
  const sid = "ses-skip";
  // A one-message transcript: too thin to mine, so the pass skips on purpose.
  loaded.capture.context.messages = [{ role: "user", content: "hello" }];
  await waitFor(() => loaded.capture.events.subscribeCalls === 2);
  loaded.capture.events.push({
    type: "session.execution.succeeded",
    data: { sessionID: sid },
  });
  await waitFor(() =>
    readEvidenceLog().some((l) => l.ev === "auto_capture_skipped"),
  );

  const ev = readEvidenceLog();
  // The pass skipped before the model call, so no model request was made.
  expect(loaded.capture.generate.calls.length).toBe(0);
  expect(ev.some((l) => l.ev === "auto_capture_skipped")).toBe(true);
  // The invariant: a deliberate skip writes NO start line. `auto_capture_start`
  // means "the pass reached adapter preparation," so writing it here would make a
  // healthy skip indistinguishable from a pass cut mid-model-call.
  expect(ev.some((l) => l.ev === "auto_capture_start")).toBe(false);
  // And the rendered health must not diagnose this healthy skip as a lost pass.
  const rendered = captureLines(captureHealth(rawLines())).join("\n");
  expect(rendered).not.toMatch(
    /started|reached adapter preparation|cut by host teardown/,
  );
});

test("disposal of an armed instance with no turn-end event records auto_capture_dispose", async () => {
  const loaded = await loadPlugin(root, {
    autoCapture: true,
    captureModel: "fake/model",
  });
  plugin = loaded;
  await waitFor(() => loaded.capture.events.subscribeCalls === 2);
  // No turn-end event is ever delivered. Disposal is the only chance to record
  // the absence — a predictive line, not an accusation of where an event went.
  await loaded.cleanup();
  plugin = undefined; // already disposed; do not double-flush in afterEach

  const miss = readEvidenceLog().find((l) => l.ev === "auto_capture_dispose");
  expect(miss).toBeDefined();
  expect(String(miss?.reason)).toBe("no_turn_end_observed");
  expect(String(miss?.armed)).toBe("true");
});

test("a cut outranks a later dispose from another instance", () => {
  const now = Date.now();
  const ago = (min: number) => new Date(now - min * 60_000).toISOString();
  // An earlier cut (a start with no completion) and a LATER dispose from a
  // different idle instance. The observed loss must win; a newer benign line
  // must not overwrite it. Recency would render the dispose and hide the cut.
  const lines = [
    `ev=plugin_load ts=${ago(120)} capture=on`,
    `ev=auto_capture_start ts=${ago(60)} sid=ses-cut trigger=idle model=fake/model`,
    `ev=auto_capture_dispose ts=${ago(1)} armed=true turn_end_events=0 passes=0 reason=no_turn_end_observed`,
  ];
  const rendered = captureLines(captureHealth(lines, 30, now)).join("\n");
  expect(rendered).toContain("reached adapter preparation");
  expect(rendered).not.toContain("NEVER FIRED");
});

// Keep evidence on one day across UTC midnight. Explicit dates and the
// real clock used by the watchdog keep their usual behavior.
function pinEvidenceDay() {
  const day = new Date();
  const format = time.dateStr;
  return spyOn(time, "dateStr").mockImplementation((d = day) => format(d));
}

test("an unwritable evidence log does not stop the capture model call", async () => {
  const loaded = await loadPlugin(root, {
    autoCapture: true,
    captureModel: "fake/model",
  });
  plugin = loaded;
  const sid = "ses-ro";
  const park = parked();
  loaded.capture.context.messages = thickMessages();
  loaded.capture.generate.park = park.promise;
  loaded.capture.generate.response = "[]";
  await waitFor(() => loaded.capture.events.waiting === 2, {
    message: "both listeners ready for ses-ro",
  });
  const date = pinEvidenceDay();
  // Arrival and inference also write to the log. Inspect the real start
  // write synchronously before the next event replaces the drop receipt.
  const starts: {
    session: string | undefined;
    calls: number;
    increment: number;
    lastEvent?: string;
    error?: string;
  }[] = [];
  const write = evidence.recordSyncBestEffort;
  const observer = spyOn(evidence, "recordSyncBestEffort").mockImplementation(
    (...args: Parameters<typeof write>) => {
      if (args[0] !== "auto_capture_start") return write(...args);
      const before = droppedEvidenceWrites()?.dropped ?? 0;
      write(...args);
      const lost = droppedEvidenceWrites();
      starts.push({
        session: args[3],
        calls: loaded.capture.generate.calls.length,
        increment: (lost?.dropped ?? 0) - before,
        lastEvent: lost?.lastEvent,
        error: lost?.lastError,
      });
    },
  );
  const file = join(evidenceDir(), `${time.dateStr()}.logfmt`);
  let readOnly = false;
  try {
    recordSync("baseline", {});
    expect(droppedEvidenceWrites()).toBeNull();
    chmodSync(file, 0o400);
    readOnly = true;
    loaded.capture.events.push({
      type: "session.execution.succeeded",
      data: { sessionID: sid },
    });
    await waitFor(() => loaded.capture.generate.calls.length === 1, {
      message: "ses-ro model call after the dropped start",
    });
    expect(starts).toEqual([
      {
        session: sid,
        calls: 0,
        increment: 1,
        lastEvent: "auto_capture_start",
        error: expect.stringMatching(/EACCES|EPERM/),
      },
    ]);
    expect(loaded.capture.context.calls).toEqual([sid]);
  } finally {
    observer.mockRestore();
    date.mockRestore();
    park.release();
    if (readOnly) chmodSync(file, 0o600);
  }
  await waitFor(() => loaded.capture.events.waiting === 2, {
    message: "both listeners finished ses-ro",
  });
});

test("every line a pass writes names that pass", async () => {
  const loaded = await loadPlugin(root, {
    autoCapture: true,
    captureModel: "fake/model",
  });
  plugin = loaded;
  loaded.capture.context.messages = thickMessages();
  loaded.capture.generate.response = JSON.stringify([
    {
      type: "context",
      scope: "archive",
      content: "The nightly archive keeps fourteen days of tarballs.",
      status: "settled",
    },
  ]);
  await waitFor(() => loaded.capture.events.subscribeCalls === 2);
  const date = pinEvidenceDay();
  try {
    const passes: string[] = [];
    for (const sid of ["ses-one", "ses-two"]) {
      loaded.capture.events.push({
        type: "session.execution.succeeded",
        data: { sessionID: sid },
      });
      // Seeing a finish prefix does not guarantee the pass field is readable.
      await waitFor(() => loaded.capture.events.waiting === 2, {
        message: `both listeners finished ${sid}`,
      });
      // The arrival line comes before the pass exists.
      const lines = readEvidenceLog().filter(
        (l) =>
          (l.sid === sid || l.session === sid) && l.ev !== "auto_capture_seen",
      );
      const events = lines.map((l) => l.ev);
      // The write gate logs its own lines.
      for (const ev of [
        "auto_capture_start",
        "gate_start",
        "capture_lag",
        "auto_capture_finish",
      ])
        expect(events).toContain(ev);
      const ids = new Set(lines.map((l) => String(l.pass)));
      expect([...ids]).toEqual([expect.stringMatching(/^[0-9a-f-]{36}$/)]);
      passes.push(...ids);
    }
    expect(new Set(passes).size).toBe(2);
  } finally {
    date.mockRestore();
  }
});

test("a pass refused before it starts does not hide an earlier cut", async () => {
  const loaded = await loadPlugin(root, {
    autoCapture: true,
    captureModel: "fake/model",
  });
  plugin = loaded;
  const sid = "ses-cut-then-refused";
  // The trace of a pass whose process exited during the model call.
  recordSync("auto_capture_start", { trigger: "idle" }, true, sid, {
    ...captureEvidenceContext(sid),
    pass: "cut-pass",
  });
  loaded.capture.context.park = Promise.reject(new Error("host unavailable"));
  loaded.capture.context.park.catch(() => {});
  await waitFor(() => loaded.capture.events.subscribeCalls === 2);
  loaded.capture.events.push({
    type: "session.execution.succeeded",
    data: { sessionID: sid },
  });
  await waitFor(() =>
    readEvidenceLog().some((l) => l.ev === "auto_capture_refused"),
  );
  expect(loaded.capture.generate.calls).toHaveLength(0);
  expect(captureHealth(rawLines()).cutPasses).toBe(1);
});
