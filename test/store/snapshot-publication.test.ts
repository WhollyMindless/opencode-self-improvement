import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { snapshotDir } from "../../src/core/config/paths.ts";
import { setPrivateWriteForTests } from "../../src/core/runtime/fs.ts";
import { snapshotFiles } from "../../src/store/files/snapshots.ts";
import { listSnapshots, restoreSnapshot } from "../../src/store/undo.ts";
import { removeStore } from "../helpers/remove-store.ts";

const day = "2026-01-01.logfmt";
const row =
  'ts=2026-01-01T00:00:00.000Z type=learning scope=demo content="first"\n';
const both = row + row.replace("00.000Z", "01.000Z").replace("first", "second");
let root: string;
let file: string;
let previousDir: string | undefined;

beforeEach(async () => {
  previousDir = process.env.OPENCODE_MEMORY_DIR;
  root = await mkdtemp(join(tmpdir(), "osi-snapshot-"));
  process.env.OPENCODE_MEMORY_DIR = root;
  file = join(root, day);
  await writeFile(file, both);
});

afterEach(() => {
  setPrivateWriteForTests();
  setSystemTime();
  if (previousDir === undefined) delete process.env.OPENCODE_MEMORY_DIR;
  else process.env.OPENCODE_MEMORY_DIR = previousDir;
  removeStore(root);
});

for (const cut of [0, row.length, both.length - 4]) {
  test(`a failed snapshot after ${cut} bytes preserves the last complete copy`, async () => {
    const [good] = await snapshotFiles([file]);
    setPrivateWriteForTests(async (path, data) => {
      await writeFile(path, data.slice(0, cut));
      throw new Error("interrupted copy");
    });
    await expect(snapshotFiles([file])).rejects.toThrow("interrupted copy");
    setPrivateWriteForTests();
    expect(await readFile(file, "utf8")).toBe(both);
    expect(await readFile(good, "utf8")).toBe(both);
    expect(await readdir(snapshotDir())).toEqual([basename(good)]);
    expect((await listSnapshots()).map((s) => s.file)).toEqual([good]);

    await rm(file);
    expect((await restoreSnapshot(good, root)).restored).toBe(true);
    expect(await readFile(file, "utf8")).toBe(both);
  });
}

test("an in-progress copy is neither listed nor directly restorable", async () => {
  setPrivateWriteForTests(async (path, data) => {
    await writeFile(path, row);
    expect(await listSnapshots()).toEqual([]);
    await expect(restoreSnapshot(path, root, "force")).rejects.toThrow(
      "invalid snapshot name",
    );
    await writeFile(path, data);
  });
  const [saved] = await snapshotFiles([file]);
  expect((await listSnapshots()).map((s) => s.file)).toEqual([saved]);
  expect(await readFile(saved, "utf8")).toBe(both);
});

test("a publication failure after the write reaches the caller", async () => {
  setPrivateWriteForTests(async (path, data) => {
    await writeFile(path, data);
    await rm(path);
  });
  await expect(snapshotFiles([file])).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readFile(file, "utf8")).toBe(both);
  expect(await listSnapshots()).toEqual([]);
});

test("competing writers at the same timestamp never replace a snapshot", async () => {
  const stamp = 1767225600000;
  setSystemTime(new Date(stamp));
  await writeFile(file, row);
  const [first] = await snapshotFiles([file]);
  await writeFile(file, both);
  // Start a second writer with a different version while the first is copying.
  const third = both.replace("second", "updated");
  let competing = "";
  setPrivateWriteForTests(async (path, data) => {
    setPrivateWriteForTests();
    await writeFile(file, third);
    [competing] = await snapshotFiles([file]);
    await writeFile(path, data);
  });
  const [saved] = await snapshotFiles([file]);
  expect(await readFile(first, "utf8")).toBe(row);
  expect(basename(first)).toBe(`${stamp}-${day}`);
  expect([basename(saved), basename(competing)].sort()).toEqual([
    `${stamp + 1}-${day}`,
    `${stamp + 2}-${day}`,
  ]);
  expect(await readFile(saved, "utf8")).toBe(both);
  expect(await readFile(competing, "utf8")).toBe(third);
  expect(await readdir(snapshotDir())).toHaveLength(3);
});
