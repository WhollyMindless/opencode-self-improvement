// Pins what the capture subscription does when the evidence log cannot be
// written while a turn is being handled.
//
// The contract:
//   The subscription survives every failure inside one event's handling, so the
//   next turn is still dispatched. The loop is the only thing that turns capture
//   on for every later turn of the process, and a receipt cannot report its own
//   failure — the log is the broken channel.
//   An evidence write never cancels the pass it describes: the pass reaches the
//   model call and completes whatever the log accepts.
//
// The failure these tests reproduce is a mid-session one. The log is writable
// while the pass begins and read-only by the time it completes, so the write
// that fails is a completion receipt, not the start receipt — the shape a
// permission change, a full disk or a swapped symlink produces after the
// plugin is already running.
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evidenceDir } from "../../src/core/config/paths.ts";
import { resetState } from "../../src/core/state.ts";
import * as time from "../../src/core/time.ts";
import { setRepoScope } from "../../src/identity/repokey.ts";
import {
  resetCaptureCooldowns,
  resetCaptureRefusals,
} from "../../src/runtime/capture.ts";
import * as evidence from "../../src/telemetry/record.ts";
import { type LoadedPlugin, loadPlugin } from "../harness.ts";
import { readEvidenceLog } from "../helpers/logfmt.ts";
import { removeStore } from "../helpers/remove-store.ts";
import { waitFor } from "../helpers/wait-for.ts";

let root: string;
let plugin: LoadedPlugin | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "osi-unwritable-"));
  process.env.OPENCODE_MEMORY_DIR = join(root, "memory");
  process.env.OPENCODE_COMMANDS_DIR = join(root, "commands");
  mkdirSync(join(root, "repo"), { recursive: true });
  resetState();
  resetCaptureCooldowns();
  resetCaptureRefusals();
  setRepoScope(null);
});

afterEach(async () => {
  await plugin?.cleanup();
  plugin = undefined;
  resetState();
  resetCaptureCooldowns();
  resetCaptureRefusals();
  setRepoScope(null);
  delete process.env.OPENCODE_MEMORY_DIR;
  delete process.env.OPENCODE_COMMANDS_DIR;
  removeStore(root);
});

// A context thick enough to mine (>=200 chars), so a pass reaches the model
// instead of skipping on a thin transcript, and a `[]` answer so it completes
// without entering the write gate.
function thickMessages(): unknown[] {
  return [
    {
      role: "user",
      content:
        "We finished the archive change. Remember that the nightly archive job keeps fourteen " +
        "days of tarballs, and the batch importer respects the staging rate limit of 120 " +
        "requests per minute per key, which matters for the importer.",
    },
    {
      role: "assistant",
      content:
        "Got it: fourteen days of tarballs in the nightly archive, and I will respect the " +
        "120 requests per minute staging limit while wiring the batch importer tooling.",
    },
  ];
}

function turnEnd(sessionID: string): unknown {
  return { type: "session.execution.succeeded", data: { sessionID } };
}

test.each([
  [
    "a turn after an unwritable evidence log still dispatches its capture",
    "completed",
  ],
  [
    "a failing capture-failure receipt does not end the subscription",
    "model_unavailable",
  ],
] as const)("%s", async (_, reason) => {
  const loaded = await loadPlugin(root, {
    autoCapture: true,
    captureModel: "fake/model",
  });
  plugin = loaded;
  const { events, context, generate } = loaded.capture;
  context.messages = thickMessages();
  generate.response = "[]";
  const drained = (turn: string) =>
    waitFor(() => events.waiting === 2, {
      message: `both listeners waiting after ${turn}`,
    });
  await drained("subscription");

  // Keep the same day file across UTC midnight without freezing the watchdog.
  const day = new Date();
  const format = time.dateStr;
  const file = join(evidenceDir(), `${format(day)}.logfmt`);
  const date = spyOn(time, "dateStr").mockImplementation((d = day) =>
    format(d),
  );
  const gate = Promise.withResolvers<void>();
  const sid = "ses-broken";
  const receipts: {
    event: string;
    reason: unknown;
    increment: number;
    lastEvent?: string;
    error?: string;
  }[] = [];
  const write = evidence.recordBestEffort;
  const observer = spyOn(evidence, "recordBestEffort").mockImplementation(
    async (...args: Parameters<typeof write>) => {
      const [event, fields] = args;
      if (
        fields?.session !== sid ||
        (event !== "auto_capture_finish" && event !== "auto_capture_refused")
      )
        return write(...args);
      const before = evidence.droppedEvidenceWrites()?.dropped ?? 0;
      await write(...args);
      const lost = evidence.droppedEvidenceWrites();
      receipts.push({
        event,
        reason: fields.reason,
        increment: (lost?.dropped ?? 0) - before,
        lastEvent: lost?.lastEvent,
        error: lost?.lastError,
      });
    },
  );
  let readOnly = false;
  try {
    events.push(turnEnd("ses-before"));
    await drained("ses-before");
    expect(generate.calls).toHaveLength(1);
    expect(readEvidenceLog()).toContainEqual(
      expect.objectContaining({
        ev: "auto_capture_finish",
        session: "ses-before",
        reason: "completed",
      }),
    );

    generate.park = gate.promise;
    if (reason === "model_unavailable")
      generate.throws = new Error("capture model unavailable");
    events.push(turnEnd(sid));
    await waitFor(() => generate.calls.length === 2, {
      message: "second model call parked",
    });
    expect(readEvidenceLog()).toContainEqual(
      expect.objectContaining({
        ev: "auto_capture_start",
        sid,
      }),
    );
    chmodSync(file, 0o400);
    readOnly = true;
    gate.resolve();
    await drained(sid);
    const expected =
      reason === "completed"
        ? ["auto_capture_finish"]
        : ["auto_capture_refused", "auto_capture_finish"];
    expect(receipts).toEqual(
      expected.map((event) => ({
        event,
        reason,
        increment: 1,
        lastEvent: event,
        error: expect.stringMatching(/EACCES|EPERM/),
      })),
    );
    expect(generate.calls).toHaveLength(2);

    // The channel remains broken while the same subscription handles a new turn.
    generate.throws = undefined;
    generate.park = undefined;
    const beforeNext = evidence.droppedEvidenceWrites()?.dropped ?? 0;
    events.push(turnEnd("ses-after"));
    await drained("ses-after");
    expect(context.calls.at(-1)).toBe("ses-after");
    expect(generate.calls).toHaveLength(3);
    expect(evidence.droppedEvidenceWrites()?.dropped ?? 0).toBeGreaterThan(
      beforeNext,
    );
  } finally {
    gate.resolve();
    observer.mockRestore();
    date.mockRestore();
    if (readOnly) chmodSync(file, 0o600);
  }
});
