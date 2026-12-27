// Snapshot/rollback (/undo analog). Snapshots are written by memory.ts before
// any mutation; restore copies one back over its original file.
//
// Daily logfmt files are SHARED across concurrent sessions, so a naive
// whole-file write can silently clobber rows another session appended after
// the snapshot. Restore is therefore conflict-aware: the snapshot cannot tell
// "rows I added since the snapshot, which undo should remove" apart from
// "rows another session added, which must survive", so that call belongs to
// the caller. The default mode CHECK refuses and lists the divergent rows;
// MERGE replays them on top of the snapshot; FORCE is the old exact rollback,
// and additionally snapshots the file it replaces, so the state it drops stays
// undoable (result.safety). Every mode consults the rejection tombstones: a
// row whose content was rejected by a human is omitted from what it publishes,
// never revived.
//
// A day file is shared across REPOSITORIES too, and foreign rows are outside
// a caller's reach in every sense: no mode revives them from the
// snapshot, rewinds them to a stale copy, or drops them. Foreign live lines
// are carried over verbatim in every mode, appended at the end — line content
// preserved, position in the shared file not — and only the caller's own rows
// take part in the audited-deletion and divergence logic. ONE exception is
// visibility, not ownership: GLOBAL rows (repo=global, or legacy unstamped)
// are visible to every reader, so every repository's rollback treats them as
// its own — a force restore may drop a global line appended after the
// snapshot (pinned in test/undo-ownership). That is "act on exactly
// what you may read", the same rule memory_forget applies to global scope.
// Admin readers (the viewer, out-of-plugin maintenance) keep the whole-file
// restore exactly as it was.
import { lstat, readFile, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { listGlob } from "../core/runtime/glob.ts";
import { deletionsFile, snapshotDir } from "../core/config/paths.ts";
import { parseLine } from "../core/logfmt/format.ts";
import {
  ensureDir,
  fileIdentity,
  writeAtomic,
} from "../core/logfmt/publish.ts";
import { readLines } from "../core/logfmt/read.ts";
import { contentHash } from "../telemetry/record.ts";
import { isWithin } from "./containment.ts";
import { snapshotFiles } from "./files/snapshots.ts";
import { LOCK_RESTORE, withStoreBatch, withStoreLock } from "./lock.ts";
import {
  ADMIN_READER,
  lineVisibleTo,
  type Reader,
} from "./model/visibility.ts";
import { tombstones } from "./tombstones/tombstone.ts";

const SNAPSHOT_NAME = /^(\d+)-(\d{4}-\d{2}-\d{2}\.logfmt)$/;

function matchSnapshotName(name: string): RegExpExecArray | null {
  const match = SNAPSHOT_NAME.exec(name);
  if (!match) return null;
  const original = match[2];
  if (!original) return null;
  const year = Number(original.slice(0, 4));
  const month = Number(original.slice(5, 7));
  const day = Number(original.slice(8, 10));
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  return date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
    ? match
    : null;
}

export interface SnapshotInfo {
  file: string;
  name: string;
  bytes: number;
  mtime: number;
}

export async function listSnapshots(): Promise<SnapshotInfo[]> {
  const out: SnapshotInfo[] = [];
  try {
    for (const f of await listGlob(snapshotDir(), "*.logfmt")) {
      if (!matchSnapshotName(f)) continue;
      const file = join(snapshotDir(), f);
      const st = await stat(file);
      out.push({ file, name: f, bytes: st.size, mtime: st.mtimeMs });
    }
  } catch {
    return [];
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

export type RestoreMode = "check" | "merge" | "force";

export interface RestoreResult {
  target: string;
  restored: boolean;
  mode: RestoreMode;
  // Snapshot of the file as it stood the moment the restore held the lock —
  // present on a force restore, which is the mode that drops rows.
  safety?: string;
  // ts of rows present in the CURRENT file but absent from the snapshot
  // (added after it — or in-place edits, listed under their original ts).
  concurrentAdded: string[];
  concurrentChanged: string[];
  // ts of rows intentionally deleted after this snapshot. CHECK and MERGE
  // leave them deleted; FORCE is the explicit recovery path — except for rows
  // whose content carries a rejection tombstone, which no mode recovers
  // (rejectedOmitted): a rejection is absolute.
  deletedOmitted: string[];
  // ts of caller-owned rows the restore omitted because their content carries a
  // rejection tombstone. Reporting them separately from deletedOmitted is the
  // contract: a deliberately-deleted row is force-recoverable, a rejected one
  // is not — recovery is human (lift the tombstone in the viewer, then
  // restore). The floor applies to every mode's published rows, not just FORCE:
  // an older snapshot identity can carry a value a human rejected through a
  // different row, which the identity-keyed deletion audit cannot catch.
  rejectedOmitted: string[];
  // Live rows owned by other repositories, whose lines are carried over
  // verbatim (appended at the end) in every mode. Admin restores
  // report 0 — there is no foreign reader.
  foreignPreserved: number;
  // A missing day file was recreated within this reader's scope. Never
  // infer this notice from the presence of private rows in the snapshot.
  recreatedFor?: "repo" | "global-only";
}

// Rows are keyed by their ts= field; unparseable lines key on the whole line.
function rowKey(line: string): string {
  return line.match(/^ts=(\S+)/)?.[1] ?? line;
}

function rows(text: string): string[] {
  return text.split("\n").filter((l) => l.trim());
}

// isWithin comes from src/containment.ts: the snapshot restore below and the
// export/import destinations are the same boundary and must not drift.
async function resolveSnapshot(
  snapshot: string,
  memoryRootDir: string,
): Promise<{ path: string; original: string }> {
  const name = basename(snapshot);
  const match = matchSnapshotName(name);
  const original = match?.[2];
  const stamp = match ? Number(match[1]) : Number.NaN;
  if (!original || !Number.isSafeInteger(stamp)) {
    throw new Error(`invalid snapshot name: ${name}`);
  }
  if (!isAbsolute(snapshot) && snapshot !== name) {
    throw new Error(
      "snapshot must be a bare name from memory_undo list or a full path",
    );
  }

  const rootResolved = resolve(memoryRootDir);
  const snapshotsResolved = resolve(rootResolved, "snapshots");
  const requestedResolved = isAbsolute(snapshot)
    ? resolve(snapshot)
    : resolve(snapshotsResolved, name);
  if (!isWithin(snapshotsResolved, requestedResolved)) {
    throw new Error(`snapshot is outside the snapshots directory: ${snapshot}`);
  }

  let rootReal: string;
  let snapshotsReal: string;
  let snapshotReal: string;
  try {
    [rootReal, snapshotsReal, snapshotReal] = await Promise.all([
      realpath(rootResolved),
      realpath(snapshotsResolved),
      realpath(requestedResolved),
    ]);
  } catch {
    throw new Error(`snapshot not found: ${snapshot}`);
  }
  if (!isWithin(rootReal, snapshotsReal)) {
    throw new Error("snapshots directory escapes the memory root");
  }
  if (!isWithin(snapshotsReal, snapshotReal)) {
    throw new Error(`snapshot is outside the snapshots directory: ${snapshot}`);
  }

  const [linkInfo, fileInfo] = await Promise.all([
    lstat(requestedResolved),
    stat(snapshotReal),
  ]);
  if (linkInfo.isSymbolicLink() || !fileInfo.isFile()) {
    throw new Error(`snapshot is not a regular file: ${snapshot}`);
  }

  return { path: snapshotReal, original };
}

// ts of every row memory_forget or a viewer delete has removed. Ordering
// against the snapshot is not needed: a snapshot row with a deletion audit
// that is absent from the live file was removed on purpose.
async function auditedDeletions(): Promise<Set<string>> {
  const deleted = new Set<string>();
  for (const line of await readLines(deletionsFile())) {
    const fields = parseLine(line);
    if (fields?.action !== "deleted" || typeof fields.original_ts !== "string")
      continue;
    deleted.add(fields.original_ts);
  }
  return deleted;
}

// Restore `snapshot` over its original file. Only `<stamp>-<YYYY-MM-DD>.logfmt`
// files inside <memory-root>/snapshots/ are accepted (the viewer restore's
// grammar); the stamp is stripped to recover the target day file. A bare name
// (as printed by the list) resolves against <memory-root>/snapshots/.
export async function restoreSnapshot(
  snapshot: string,
  memoryRootDir: string,
  mode: RestoreMode = "check",
  reader: Reader = ADMIN_READER,
): Promise<RestoreResult> {
  const snap = await resolveSnapshot(snapshot, memoryRootDir);
  // A restore can replace either seat of a merge. Join its outer lock before
  // taking a day-file lock so both seats stay stable through retirement.
  return withStoreBatch(
    memoryRootDir,
    "update-order",
    () => restoreResolvedSnapshot(snap, memoryRootDir, mode, reader),
    LOCK_RESTORE,
  );
}

async function validateRestoreTarget(realTarget: string, original: string) {
  let targetInfo: Awaited<ReturnType<typeof lstat>> | undefined;
  try {
    targetInfo = await lstat(realTarget);
  } catch (err) {
    if (!(err instanceof Error && "code" in err && err.code === "ENOENT"))
      throw err;
  }
  if (targetInfo) {
    if (targetInfo.isSymbolicLink()) {
      throw new Error(
        `snapshot target must not be a symbolic link: ${original}`,
      );
    }
    const targetReal = await realpath(realTarget);
    if (relative(realTarget, targetReal) !== "") {
      throw new Error(
        `snapshot target must not be a symbolic link: ${original}`,
      );
    }
    if (!targetInfo.isFile())
      throw new Error(`snapshot target is not a file: ${original}`);
  }
}

async function restoreResolvedSnapshot(
  snap: Awaited<ReturnType<typeof resolveSnapshot>>,
  memoryRootDir: string,
  mode: RestoreMode,
  reader: Reader,
): Promise<RestoreResult> {
  const rootReal = await realpath(resolve(memoryRootDir));
  const realTarget = resolve(rootReal, snap.original);
  if (!isWithin(rootReal, realTarget)) {
    throw new Error(
      `snapshot target escapes the memory root: ${snap.original}`,
    );
  }
  // Lock the same lexical path as appends so both join the same queue.
  const target = resolve(memoryRootDir, snap.original);
  const rawSnapLines = rows(await readFile(snap.path, "utf8"));

  // Comparing and publishing happen under the same lock: a divergence check on
  // a stale read would wave through a row that landed after it. A restore waits
  // for the store rather than proceeding unlocked, because "force" deliberately
  // drops rows — doing that on top of a racing writer would drop rows nobody
  // agreed to drop.
  return withStoreLock(
    target,
    async () => {
      // Appends replace the day file. Keep lstat and realpath together
      // with the read, after any writer ahead of us has published.
      await validateRestoreTarget(realTarget, snap.original);
      // Identity before the first read of `target` here: everything published
      // below derives from what this read sees (logfmt.ts handoverRename).
      const since = await fileIdentity(target);
      let current: string | undefined;
      try {
        current = await readFile(target, "utf8");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
      const curLines = rows(current ?? "");
      // Deliberate deletions are read inside the lock too, so a forget that
      // finished just before this restore is honoured.
      const audited =
        mode !== "force" ? await auditedDeletions() : new Set<string>();
      // Rejection tombstones are keyed on the VALUE, and a rejection is
      // absolute (decision A): no tool lifts one, so EVERY mode reads them
      // and applies the content-hash floor to the caller-owned rows it publishes
      // (see the floor below), not just FORCE. The identity-keyed deletion audit
      // above cannot catch a rejected value carried by an older snapshot
      // identity, so the value floor is what closes that route. Read inside the
      // lock, like the deletion audit, so a forget that finished just before
      // this restore is honoured.
      const rejected = new Set((await tombstones()).map((t) => t.ch));
      // Ownership before anything else: rows a foreign repo owns are
      // excluded from the snapshot side in EVERY mode (never revived, never
      // rewound), excluded from the deletion audit and the divergence
      // bookkeeping (not this caller's to reason about), and carried verbatim
      // from the live file, appended at the end.
      const snapOwn = rawSnapLines.filter((l) => lineVisibleTo(l, reader));
      // One pass partitions the live lines (review N2): a whole-file restore
      // has no business parsing every line three times.
      const curOwn: string[] = [];
      const curForeign: string[] = [];
      for (const l of curLines)
        (lineVisibleTo(l, reader) ? curOwn : curForeign).push(l);
      const live = new Set(curOwn.map(rowKey));
      const deletedOmitted: string[] = [];
      const snapLines = snapOwn.filter((line) => {
        const key = rowKey(line);
        if (!audited.has(key) || live.has(key)) return true;
        deletedOmitted.push(key);
        return false;
      });

      const snapByKey = new Map(snapLines.map((l) => [rowKey(l), l]));
      const concurrentAdded: string[] = [];
      const concurrentChanged: string[] = [];
      const curByKey = new Map<string, string>();
      for (const l of curOwn) {
        const k = rowKey(l);
        curByKey.set(k, l);
        const s = snapByKey.get(k);
        if (s === undefined) concurrentAdded.push(k);
        else if (s !== l) concurrentChanged.push(k);
      }

      // CHECK keeps its documented conservatism ( control): ANY divergence
      // of the shared file — including other repositories' rows, which FORCE
      // and MERGE now provably leave untouched — refuses until the caller picks
      // a mode deliberately. The refusal is a "the file moved, say again on
      // purpose" gate, not a clobber prediction.
      if (mode === "check") {
        const snapAll = new Map(rawSnapLines.map((l) => [rowKey(l), l]));
        for (const l of curForeign) {
          const k = rowKey(l);
          const s = snapAll.get(k);
          if (s === undefined) concurrentAdded.push(k);
          else if (s !== l) concurrentChanged.push(k);
        }
      }

      if (
        mode === "check" &&
        (concurrentAdded.length || concurrentChanged.length)
      ) {
        return {
          target,
          restored: false,
          mode,
          concurrentAdded,
          concurrentChanged,
          deletedOmitted,
          rejectedOmitted: [],
          foreignPreserved: curForeign.length,
        };
      }

      // The caller-owned rows this restore will publish, before the rejection
      // floor. FORCE and CHECK publish the snapshot's own rows; MERGE is a
      // deliberate superset — it keeps the CURRENT version of rows the snapshot
      // also has (in-place edits, e.g. a supersede stamp, win), then appends the
      // rows the snapshot never saw. Rows the snapshotter wrote after the
      // snapshot are NOT dropped by MERGE; choose FORCE for that.
      let pubOwn = snapLines;
      if (mode === "merge") {
        pubOwn = snapLines
          .map((l) => curByKey.get(rowKey(l)) ?? l)
          .concat(curOwn.filter((l) => !snapByKey.has(rowKey(l))));
      }

      // Rejection is absolute: the content-hash floor is
      // the last gate before publishing, applied to the caller-owned rows of
      // EVERY mode. A row whose content carries a tombstone is omitted here and
      // reported in rejectedOmitted, so the store never ends up holding an
      // active row it also records as rejected. This closes the route the
      // identity-keyed deletion audit above cannot: an older snapshot identity
      // carrying a value a human later rejected through a DIFFERENT row (a force
      // rollback drops the original with no audit, then a later copy is
      // forgotten). The tombstone file itself is read-only to a restore —
      // mis-forget recovery stays human. Foreign rows are carried verbatim and
      // never filtered: they are outside this caller's reach.
      const rejectedOmitted: string[] = [];
      if (rejected.size > 0) {
        pubOwn = pubOwn.filter((line) => {
          const content = parseLine(line)?.content;
          if (typeof content !== "string") return true;
          if (!rejected.has(contentHash(content))) return true;
          rejectedOmitted.push(rowKey(line));
          return false;
        });
      }

      // FORCE is the mode that drops rows, so the file it replaces is
      // snapshotted HERE — inside the lock, which is what makes rows a
      // concurrent session appended moments earlier part of the copy. A caller
      // that snapshots before this call races the very write it means to save.
      const safety =
        mode === "force" ? (await snapshotFiles([target]))[0] : undefined;

      // Foreign live lines are re-admitted verbatim in every mode, appended at
      // the end — line content preserved, position not. Under the admin
      // reader curForeign is empty and the write is the historical whole-file
      // restore, byte for byte — modulo the rejected-row omission above, which
      // applies to every reader and every mode: a rejection is absolute, not
      // per-repository.
      const out = pubOwn.concat(curForeign);
      await ensureDir(memoryRootDir);
      await writeAtomic(target, out.length ? out.join("\n") + "\n" : "", since);
      return {
        target,
        restored: true,
        ...(current === undefined && reader.kind !== "admin"
          ? { recreatedFor: reader.kind }
          : {}),
        mode,
        safety,
        concurrentAdded,
        concurrentChanged,
        deletedOmitted,
        rejectedOmitted,
        foreignPreserved: curForeign.length,
      };
    },
    LOCK_RESTORE,
  );
}
