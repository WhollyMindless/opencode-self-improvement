// Capture-time file keys (POC: file-keyed surfacing). The files a memory is
// tagged with come from the session's OWN tool history at capture time —
// deterministic, never a model claim, never dependent on compaction having
// run. These tests pin the extraction: writes before reads, newest first,
// deduped, capped; non-path args (commands, search patterns, prose) rejected.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterTool, touchedFiles } from "../../src/capture/triggers.ts";
import { MAX_FILES } from "../../src/store/model/memory.ts";
import { resetState, setCurrent } from "../../src/core/state.ts";
import { removeStore } from "../helpers/remove-store.ts";

let root: string;
let old: string | undefined;
beforeEach(() => {
  old = process.env.OPENCODE_MEMORY_DIR;
  root = mkdtempSync(join(tmpdir(), "osi-touched-"));
  process.env.OPENCODE_MEMORY_DIR = root;
  resetState();
});
afterEach(() => {
  resetState();
  if (old === undefined) delete process.env.OPENCODE_MEMORY_DIR;
  else process.env.OPENCODE_MEMORY_DIR = old;
  removeStore(root);
});

async function call(id: string, tool: string, args: Record<string, unknown>) {
  setCurrent({ sessionID: "s1", callID: id, tool });
  await afterTool(
    { sessionID: "s1", callID: id, tool, args },
    { output: "ok", metadata: { exitCode: 0 } },
  );
}

test("writes before reads, newest first within each bucket, deduped", async () => {
  await call("r1", "read", { filePath: "django/a.py" });
  await call("e1", "edit", { filePath: "django/b.py" });
  await call("r2", "read", { filePath: "django/a.py" });
  await call("w1", "write", { filePath: "django/c.py" });
  expect(touchedFiles("s1")).toEqual([
    "django/c.py",
    "django/b.py",
    "django/a.py",
  ]);
});

test("bash commands and grep patterns are not file paths", async () => {
  await call("b1", "bash", {
    command: "PYTHONPATH=. python tests/runtests.py admin_filters",
  });
  await call("g1", "grep", { pattern: "Meta.ordering" });
  await call("gl1", "glob", { pattern: "tests/**/filters.py" });
  expect(touchedFiles("s1")).toEqual([]);
});

test("prose-shaped and over-long args are rejected", async () => {
  await call("r1", "read", { filePath: "some file with spaces.py" });
  await call("r2", "read", { filePath: `x${"y".repeat(300)}.py` });
  expect(touchedFiles("s1")).toEqual([]);
});

test("backslashes identify paths even without a short extension", async () => {
  await call("r1", "read", { filePath: "infra\\Dockerfile" });
  await call("r2", "read", { filePath: "infra\\build.gradle" });
  await call("e1", "edit", { filePath: "C:\\repo\\infra\\Dockerfile" });
  await call("r3", "read", { filePath: "infra\\sk-loading-placeholder-card" });
  expect(touchedFiles("s1")).toEqual([
    "C:\\repo\\infra\\Dockerfile",
    "infra\\build.gradle",
    "infra\\Dockerfile",
  ]);
});

test("a bare filename with an extension counts as a path", async () => {
  await call("r1", "read", { filePath: "filters.py" });
  expect(touchedFiles("s1")).toEqual(["filters.py"]);
});

test(`capped at MAX_FILES=${MAX_FILES}`, async () => {
  for (let i = 0; i < MAX_FILES + 4; i++)
    await call(`r${i}`, "read", { filePath: `django/f${i}.py` });
  expect(touchedFiles("s1")).toHaveLength(MAX_FILES);
});

test("a file both read and written counts once — dedupe spans both buckets", async () => {
  // The cap slice must not spend two of MAX_FILES slots on one path that
  // was read AND written: dedupe across writes+reads happens BEFORE the
  // slice, so a read-then-write of the same file is one key.
  await call("r1", "read", { filePath: "django/a.py" });
  await call("e1", "edit", { filePath: "django/a.py" });
  expect(touchedFiles("s1")).toEqual(["django/a.py"]);
});

test("credential-shaped paths are omitted, safe paths kept", async () => {
  // An automatic path that would fail the store's secret guard is dropped
  // at capture time — the row still lands, minus the unsafe key.
  await call("r1", "read", { filePath: "src/sk-loading-placeholder-card.tsx" });
  await call("r2", "read", { filePath: "django/a.py" });
  expect(touchedFiles("s1")).toEqual(["django/a.py"]);
});

test("comma paths never spend a file slot or split into unrelated keys", async () => {
  await call("r", "read", { filePath: "src/first.ts" });
  for (let i = 0; i < MAX_FILES - 1; i++)
    await call(`w${i}`, "write", { filePath: `src/other${i}.ts` });
  await call("e", "edit", { filePath: "src/order,archive.ts" });
  const files = touchedFiles("s1");
  expect(files).toHaveLength(MAX_FILES);
  expect(files).toContain("src/first.ts");
  expect(files).not.toContain("src/order,archive.ts");
});

test("an idle session has no file keys", () => {
  expect(touchedFiles("never-seen")).toEqual([]);
});
