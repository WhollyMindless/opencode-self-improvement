// File-keyed surfacing, end to end through the real capture flow: a session
// touches files, the turn-end trigger fires a capture, and the stored row
// carries the touched files — read back from the store, not asserted on a
// mock. The join test: touchedFiles extraction (triggers.ts) wired into the
// capture write step (runtime/capture.ts) through the gate to the logfmt row.
// Compaction is never pushed: the only trigger is a turn-end event, so a run
// that never compacts still files its file keys.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetCaptureCursors } from "../../src/capture/policy.ts";
import { resetState } from "../../src/core/state.ts";
import { setRepoScope } from "../../src/identity/repokey.ts";
import { resetCaptureCooldowns, resetSessionModels } from "../../src/index.ts";
import { loadAll } from "../../src/store/files/load.ts";
import { isActive } from "../../src/store/model/predicates.ts";
import { loadPlugin } from "../harness.ts";
import { readEvidenceLog as evidence, sleep } from "../helpers/logfmt.ts";
import { removeStore } from "../helpers/remove-store.ts";
import { waitFor } from "../helpers/wait-for.ts";

let root: string;
let liveRoot: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "osi-capture-files-"));
  process.env.OPENCODE_MEMORY_DIR = join(root, "memory");
  setRepoScope(null);
  process.env.OPENCODE_COMMANDS_DIR = join(root, "commands");
  liveRoot = join(root, "repo");
  mkdirSync(liveRoot, { recursive: true });
  resetState();
  resetCaptureCooldowns();
  resetSessionModels();
  resetCaptureCursors();
});
afterEach(() => {
  delete process.env.OPENCODE_MEMORY_DIR;
  delete process.env.OPENCODE_COMMANDS_DIR;
  removeStore(root);
});

const SID = "ses-files-e2e";

describe("capture-time file keys (turn end -> gate -> stored row)", () => {
  test("a captured row carries the session's touched files, no compaction", async () => {
    const loaded = await loadPlugin(liveRoot, {
      autoCapture: true,
      captureModel: "fake/model",
    });
    await waitFor(() => loaded.capture.events.subscribeCalls === 2);
    // The session touches files: two edits and a read, recorded as they
    // happen by the tool.execute.after hook — the touch stream the capture
    // reads at write time.
    await loaded["tool.execute.after"](
      {
        tool: "edit",
        sessionID: SID,
        callID: "C1",
        args: { filePath: "django/b.py" },
      },
      { title: "edit", output: "ok", metadata: { exitCode: 0 } },
    );
    await loaded["tool.execute.after"](
      {
        tool: "read",
        sessionID: SID,
        callID: "C2",
        args: { filePath: "django/a.py" },
      },
      { title: "read", output: "content", metadata: {} },
    );
    await loaded["tool.execute.after"](
      {
        tool: "edit",
        sessionID: SID,
        callID: "C3",
        args: { filePath: "django/c.py" },
      },
      { title: "edit", output: "ok", metadata: { exitCode: 0 } },
    );
    // A comma in a single filename must not create two unrelated keys on disk.
    await loaded["tool.execute.after"](
      {
        tool: "read",
        sessionID: SID,
        callID: "C4",
        args: { filePath: "src/order,archive.ts" },
      },
      { title: "read", output: "content", metadata: {} },
    );
    loaded.capture.context.messages = [
      { role: "user", content: "x".repeat(300) },
    ];
    loaded.capture.generate.response = JSON.stringify([
      {
        type: "learning",
        scope: "validators",
        content:
          "The validator params carry the provided value so custom messages interpolate it.",
      },
    ]);
    // The ONLY trigger is a turn-end event. No compaction record is pushed
    // anywhere in this test: if the file keys depended on compaction, they
    // would be absent here.
    loaded.capture.events.push({
      type: "session.execution.succeeded",
      data: { sessionID: SID },
    });
    await waitFor(() =>
      evidence().some((l) => l.ev === "capture_lag" && l.session === SID),
    );
    expect(
      evidence().find((l) => l.ev === "capture_lag" && l.session === SID)
        ?.outcome,
    ).toBe("candidates");
    const rows = (await loadAll()).filter(isActive);
    expect(rows).toHaveLength(1);
    // Writes before reads, newest first within each bucket: c.py and b.py
    // (edits, c newest), then a.py (read).
    expect(rows[0]?.files).toEqual([
      "django/c.py",
      "django/b.py",
      "django/a.py",
    ]);
    expect(rows[0]?.tags).toContain("auto-capture");
    await loaded.cleanup();
  });

  test("a capture with no file-touching tools lands a row without files", async () => {
    const loaded = await loadPlugin(liveRoot, {
      autoCapture: true,
      captureModel: "fake/model",
    });
    await waitFor(() => loaded.capture.events.subscribeCalls === 2);
    // A bash-only session: engagement without file paths.
    await loaded["tool.execute.after"](
      {
        tool: "bash",
        sessionID: "ses-bash",
        callID: "B1",
        args: { command: "make test" },
      },
      { title: "bash", output: "ok", metadata: { exitCode: 0 } },
    );
    loaded.capture.context.messages = [
      { role: "user", content: "x".repeat(300) },
    ];
    loaded.capture.generate.response = JSON.stringify([
      {
        type: "learning",
        scope: "build",
        content: "The build runs from the repository root with make test.",
      },
    ]);
    loaded.capture.events.push({
      type: "session.execution.succeeded",
      data: { sessionID: "ses-bash" },
    });
    await waitFor(() =>
      evidence().some(
        (l) => l.ev === "capture_lag" && l.session === "ses-bash",
      ),
    );
    const rows = (await loadAll()).filter(isActive);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.files ?? []).toEqual([]);
    await loaded.cleanup();
  });

  test("file keys snapshot at pass submission — edits during the model call do not replace them", async () => {
    const loaded = await loadPlugin(liveRoot, {
      autoCapture: true,
      captureModel: "fake/model",
    });
    await waitFor(() => loaded.capture.events.subscribeCalls === 2);
    // The session touches files BEFORE the capture pass is submitted to the
    // model. These are the keys the row must carry.
    await loaded["tool.execute.after"](
      {
        tool: "edit",
        sessionID: SID,
        callID: "C1",
        args: { filePath: "django/b.py" },
      },
      { title: "edit", output: "ok", metadata: { exitCode: 0 } },
    );
    await loaded["tool.execute.after"](
      {
        tool: "read",
        sessionID: SID,
        callID: "C2",
        args: { filePath: "django/a.py" },
      },
      { title: "read", output: "content", metadata: {} },
    );
    loaded.capture.context.messages = [
      { role: "user", content: "x".repeat(300) },
    ];
    loaded.capture.generate.response = JSON.stringify([
      {
        type: "learning",
        scope: "validators",
        content:
          "The validator params carry the provided value so custom messages interpolate it.",
      },
    ]);
    // Park the model call: the pass is submitted (snapshot taken) and then
    // stalls inside generation.
    let release!: () => void;
    loaded.capture.generate.park = new Promise<void>((r) => (release = r));
    loaded.capture.events.push({
      type: "session.execution.succeeded",
      data: { sessionID: SID },
    });
    await waitFor(() => loaded.capture.generate.calls.length === 1);
    // Eight MORE edits land while generation is parked. Reading the touch
    // history at write time instead of at submission would replace the
    // snapshot with these.
    for (let i = 0; i < 8; i++) {
      await loaded["tool.execute.after"](
        {
          tool: "edit",
          sessionID: SID,
          callID: `L${i}`,
          args: { filePath: `django/late${i}.py` },
        },
        { title: "edit", output: "ok", metadata: { exitCode: 0 } },
      );
    }
    release();
    await waitFor(() =>
      evidence().some((l) => l.ev === "capture_lag" && l.session === SID),
    );
    const rows = (await loadAll()).filter(isActive);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.files).toEqual(["django/b.py", "django/a.py"]);
    await loaded.cleanup();
  });
});
