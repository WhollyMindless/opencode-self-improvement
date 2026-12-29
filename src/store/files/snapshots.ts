import { randomUUID } from "node:crypto";
import { link, open, readFile, unlink } from "node:fs/promises";
import { writePrivateBytes } from "../../core/runtime/fs.ts";
import { basename, join } from "node:path";
import { snapshotDir } from "../../core/config/paths.ts";
import { type Fields, parseLine } from "../../core/logfmt/format.ts";
import {
  ensureDir,
  fileIdentity,
  writeAtomic,
} from "../../core/logfmt/publish.ts";
import { readLines } from "../../core/logfmt/read.ts";
import { LOCK_WRITE, withStoreLock } from "../lock.ts";

// Copy `file` into snapshots/ before a mutation.
export async function snapshotBefore(file: string): Promise<void> {
  await snapshotFiles([file]);
}

// Read-modify-write ONE row of a store file: read, rewrite the line, publish
// atomically, all under the store lock, so an append or another rewrite by a
// concurrent session cannot be overwritten by our stale copy. Resolves to null
// when the row is not in this file, otherwise the mutation's outcome.
export async function stampRow(
  file: string,
  ts: string,
  mutate: (fields: Fields) => string | null,
): Promise<boolean | null> {
  return withStoreLock(
    file,
    async () => {
      // Identity BEFORE the read: it pins the state `lines` was derived from,
      // so writeAtomic can refuse to publish if anything moved the file
      // meanwhile (Windows retry path — see handoverRename in src/core/logfmt/publish.ts).
      const since = await fileIdentity(file);
      const lines = await readLines(file);
      const idx = lines.findIndex((l) => {
        const f = parseLine(l);
        return f && f.ts === ts;
      });
      if (idx === -1) return null;
      const parsed = parseLine(lines[idx]);
      if (!parsed) return false;
      const next = mutate(parsed);
      if (next === null) return false;
      lines[idx] = next;
      await snapshotBefore(file);
      await writeAtomic(file, lines.join("\n") + "\n", since);
      return true;
    },
    LOCK_WRITE,
  );
}

// Undo accepts only <epoch-ms>-<day>.logfmt. Keep the copy outside that
// grammar until it is complete. A hard link publishes it without replacing
// a snapshot that another process created in the same millisecond.
async function publishSnapshot(
  file: string,
  contents: Buffer,
): Promise<string> {
  const dir = snapshotDir();
  await ensureDir(dir);
  const tmp = join(dir, `.snapshot-${randomUUID()}.tmp`);
  const handle = await open(tmp, "wx", 0o600);
  try {
    await handle.close();
    await writePrivateBytes(tmp, contents);
    for (let stamp = Date.now(); ; stamp++) {
      const snap = join(dir, `${stamp}-${basename(file)}`);
      try {
        await link(tmp, snap);
        return snap;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      }
    }
  } finally {
    await unlink(tmp).catch(() => undefined);
  }
}

// Snapshot-before-mutate: copy each affected file into snapshots/ so /undo can
// restore it. Returns the paths in input order, skipping missing files.
export async function snapshotFiles(files: string[]): Promise<string[]> {
  const snaps: string[] = [];
  for (const file of files) {
    let contents: Buffer;
    try {
      contents = await readFile(file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw err;
    }
    snaps.push(await publishSnapshot(file, contents));
  }
  return snaps;
}
