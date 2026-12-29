// Non-destructive viewer mutations (the human-approved branch of the write gate).
// An EDIT snapshots the pre-mutation file, appends the replacement, then
// marks the old entry superseded. A DELETE snapshots the pre-mutation
// file and removes the entry plus an audited reason. Nothing is ever destroyed:
// every pre-mutation state is retained (git-style, one snapshot per mutation)
// and the old entry stays visible as superseded. Block is the poison
// intervention: keep the entry on disk but hide it from every read path.
// All mutations require a reason and write audit + evidence lines.
import { deletionsFile } from "../core/config/paths.ts";
import { addBlock, removeBlock } from "../store/blocklist.ts";
import {
  record,
  chainId,
  contentHash,
  targetRepoFields,
} from "../telemetry/record.ts";
import { removeTombstone, tombstone } from "../store/tombstones/tombstone.ts";
import { redactSecrets } from "../store/secrets.ts";
import { formatLine, parseLine } from "../core/logfmt/format.ts";
import {
  appendLog,
  fileIdentity,
  writeAtomic,
} from "../core/logfmt/publish.ts";
import { readLines } from "../core/logfmt/read.ts";
import { withStoreLock, LOCK_WRITE } from "../store/lock.ts";
import { appendMemory } from "../store/files/append.ts";
import { loadAll, memoryFiles } from "../store/files/load.ts";
import { snapshotFiles } from "../store/files/snapshots.ts";
import { markSuperseded } from "../store/files/supersede.ts";
import { type Memory } from "../store/model/memory.ts";
import { releaseQuarantine } from "../store/quarantine/release.ts";
import { assertViewerWriteAllowed } from "./rejections.ts";

export interface EditInput {
  ts: string;
  type: string;
  scope: string;
  content: string;
  issue?: string;
  tags?: string[];
  reason: string;
}

export interface DeleteInput {
  ts: string;
  reason: string;
}

export interface MutationResult {
  action: "edited" | "deleted";
  ts: string;
  superseded_by?: string;
  snapshot: string;
  audit: string;
  chain: string;
}

function requireReason(reason: string): void {
  if (!reason.trim()) throw new Error("reason is required");
}

async function findMemory(ts: string): Promise<Memory> {
  const m = (await loadAll()).find((x) => x.ts === ts);
  if (!m) throw new Error(`memory not found: ${ts}`);
  return m;
}

// Non-destructive edit: publish the replacement before retiring the original.
//
// ORIGIN PRESERVATION: the replacement carries the target's repo stamp
// verbatim. The viewer is an ADMIN entry point with no repository scope of
// its own; letting appendMemory resolve the stamp from that null scope used
// to leave every edited row unstamped — i.e. silently GLOBAL, recallable and
// injectable in every other project. An edit must never widen visibility: a
// row from repo A stays invisible everywhere except A (and global rows, as
// before) after an edit. Making a row global is a deliberate action (the
// `global` flag on memory_remember), never a side effect of who clicked edit.
// An unstamped target (legacy row, or one explicitly stored global) has no
// origin to carry: the replacement is stamped explicitly "global" — same
// visibility as the absent stamp, and now honest about it on the line itself.
export async function editMemory(input: EditInput): Promise<MutationResult> {
  requireReason(input.reason);
  const chain = chainId();
  const target = await findMemory(input.ts);
  // The row may have changed since the viewer opened the form. Never
  // redirect an edit to a successor the operator hasn't reviewed.
  if (target.superseded_by !== undefined)
    throw new Error(
      "This memory has been superseded. Refresh and review the current entry before editing.",
    );

  // Editing is not an implicit un-reject. Refuse before snapshots, appends,
  // retirement or audit so a rejected edit leaves its original row intact.
  await assertViewerWriteAllowed(input.content);
  const snapshot = await snapshotFiles([target.file]);
  const newTs = await appendMemory({
    type: input.type || target.type,
    scope: input.scope || target.scope,
    content: input.content,
    // Omitted metadata survives the edit: the usual UI sends
    // type/scope/content/reason, and dropping the old issue/tags/kw erased
    // import/auto-capture provenance and retrieval aliases from a row whose
    // prose only got a typo fix. files ride along: a typo fix must not kill
    // the row's file keys.
    issue: input.issue ?? target.issue,
    tags: input.tags ?? target.tags,
    kw: target.kw,
    files: target.files,
    status: target.status,
    repo: target.repo ?? "global",
    repoPath: target.repo ? target.repoPath : undefined,
  });
  const retired: string[] = [];
  try {
    const marked = await markSuperseded(
      input.ts,
      {
        superseded_by: newTs,
        reason: "human_edit",
      },
      retired,
    );
    if (!marked)
      throw new Error("The original was removed or superseded during the edit");
  } catch (err) {
    throw new Error(
      `viewer edit PARTIAL: replacement ${newTs} IS on disk; original ${input.ts} ${retired.includes(input.ts) ? "IS retired" : "was NOT retired by this edit"}. Stopped: ${String(err)}. Refresh and inspect the original and replacement before retrying.`,
    );
  }
  await audit("edited", target, input.ts, newTs, input.reason);
  await record("viewer_edit", {
    chain,
    ts: newTs,
    original: input.ts,
    supersedes: input.ts,
    reason: input.reason,
    snapshot: snapshot[0] ?? "-",
    op: "write",
    // the line inherits the target's repository, so a repo-B edit is
    // private to B (and admin), never a global broadcast of the reason.
    ...targetRepoFields(target),
  });

  return {
    action: "edited",
    ts: input.ts,
    superseded_by: newTs,
    snapshot: snapshot[0] ?? "-",
    audit: deletionsFile(),
    chain,
  };
}

// Non-destructive delete: snapshot the pre-state, remove the entry, audit.
export async function deleteMemory(
  input: DeleteInput,
): Promise<MutationResult> {
  requireReason(input.reason);
  const chain = chainId();
  const target = await findMemory(input.ts);

  // Snapshot, filter and republish happen as one locked step, so a row another
  // session appended while we read cannot be filtered out with the target.
  let snapshot: string[] = [];
  await withStoreLock(
    target.file,
    async () => {
      const since = await fileIdentity(target.file);
      const lines = await readLines(target.file);
      const kept = lines.filter((l) => {
        const f = parseLine(l);
        return !(f && f.ts === input.ts);
      });
      if (kept.length === lines.length)
        throw new Error(`memory line not found: ${input.ts}`);
      snapshot = await snapshotFiles([target.file]);
      await writeAtomic(
        target.file,
        kept.join("\n") + (kept.length ? "\n" : ""),
        since,
      );
    },
    LOCK_WRITE,
  );

  await audit("deleted", target, input.ts, undefined, input.reason);
  await record("prune", {
    chain,
    mem: input.ts,
    reason: input.reason,
    snapshot: snapshot[0] ?? "-",
    audit: deletionsFile(),
    tool: "memory_viewer",
    // same inheritance as viewer_edit — a delete of a private row is
    // not a globally readable event.
    ...targetRepoFields(target),
  });

  return {
    action: "deleted",
    ts: input.ts,
    snapshot: snapshot[0] ?? "-",
    audit: deletionsFile(),
    chain,
  };
}

async function audit(
  action: "edited" | "deleted",
  mem: Memory,
  originalTs: string,
  newTs: string | undefined,
  reason: string,
): Promise<void> {
  await appendLog(
    deletionsFile(),
    formatLine({
      ts: new Date().toISOString(),
      action,
      original_ts: originalTs,
      ...(newTs ? { superseded_by: newTs } : {}),
      type: mem.type,
      scope: mem.scope,
      content: mem.content,
      // Origin survives the audit record: the viewer's restore-entry
      // path reads these lines, and a restore of a repo-private row must be
      // able to re-stamp what was deleted. A line with no stamp is the
      // legacy/unstamped case — restore leaves it global, as documented.
      repo: mem.repo,
      repoPath: mem.repoPath,
      // tags (which carry quarantine), kw, files, issue and status survive
      // the same way, so restoring a deleted row cannot silently release
      // quarantine or drop provenance. Absent metadata writes nothing — the
      // legacy fallback the restore path documents.
      tags: mem.tags?.length ? mem.tags.join(",") : undefined,
      kw: mem.kw?.length ? mem.kw.join(",") : undefined,
      files: mem.files?.length ? mem.files.join(",") : undefined,
      issue: mem.issue,
      status: mem.status,
      // Same write-boundary rule as evidence: an audit reason is
      // human prose and must not persist a recognized credential.
      reason: redactSecrets(reason),
    }),
  );
}

// The origin lookup must NOT go through loadAll(). loadAll
// intentionally hides blocklisted rows, but releaseQuarantine scans the raw
// day files and acts on them anyway — so a blocked private row released from
// the viewer resolved to no target, and its evidence line fell back to the
// unstamped/global reading: the operator's reason leaked to every other
// repository's memory_evidence. This reads the same raw files the release
// acts on, and returns ONLY the origin fields, never content.
async function findTargetOrigin(
  ts: string,
): Promise<{ repo?: string; repoPath?: string } | undefined> {
  for (const file of await memoryFiles()) {
    for (const line of await readLines(file)) {
      const f = parseLine(line);
      if (f && f.ts === ts)
        return {
          repo: typeof f.repo === "string" ? f.repo : undefined,
          repoPath: typeof f.repoPath === "string" ? f.repoPath : undefined,
        };
    }
  }
  return undefined;
}

export async function releaseQuarantinedMemory(
  ts: string,
  reason: string,
): Promise<{
  released: boolean;
  reason?: "not_found" | "not_quarantined";
  auditError?: string;
}> {
  // Layered with ReleaseQuarantineBody's trim/min check. Neither layer alone
  // is pinned by the route rejection test; direct callers still need this one.
  requireReason(reason);
  // Resolve the target's origin BEFORE releasing so the audit line can
  // inherit it. A not_found noop has no row — no origin exists to
  // carry, and the line names nothing private, so it stays unstamped. The
  // lookup is unfiltered (F1 on): a blocklisted row is still a row the
  // release below can act on, and its evidence must carry its repo.
  const target = await findTargetOrigin(ts);
  const outcome = await releaseQuarantine(ts);
  const result =
    outcome === "released"
      ? { released: true }
      : { released: false, reason: outcome };
  try {
    await record(
      result.released ? "quarantine_released" : "quarantine_release_noop",
      {
        mem: ts,
        reason,
        outcome,
        source: "viewer",
        ...(target ? targetRepoFields(target) : {}),
      },
      false,
    );
    return result;
  } catch {
    // Release is already durable; an audit failure must not pretend otherwise.
    return {
      ...result,
      auditError: `${result.released ? "Release succeeded" : `No release applied (${outcome})`}, but its audit line could not be recorded.`,
    };
  }
}

// Blocking is a human rejection, so it tombstones the VALUE as well as hiding
// the row: without that, re-ingesting the source stores the same content
// again under a fresh `ts` and the block silently stops protecting anything.
// Order matters — the block is what the operator asked for and lands first; a
// failure to tombstone leaves the row hidden (no data loss) rather than the
// reverse (row visible, rejection half-applied).
export async function blockMemory(input: {
  ts: string;
  reason: string;
}): Promise<string> {
  requireReason(input.reason);
  const mem = await findMemory(input.ts);
  await addBlock(input.ts, input.reason);
  await tombstone(mem.content, {
    reason: redactSecrets(input.reason),
    source: "block",
    scope: mem.scope,
    type: mem.type,
  });
  return input.ts;
}

// Un-blocking withdraws the rejection, so it lifts the tombstone too — leaving
// it would mean the value stays refused while the row it was refused on is
// back in view. The tombstone is keyed on the value, so this withdraws the
// rejection of that content wherever else a copy of it was blocked; that is the
// same decision the tombstone made when it was written.
// The lift is conditional on an actual un-block: a no-op on a row that
// was never blocked must not withdraw the rejection still guarding a blocked
// identical copy, which would let the value be re-ingested.
export async function unblockMemory(ts: string): Promise<boolean> {
  const removed = await removeBlock(ts);
  if (!removed) return false;
  const mem = (await loadAll()).find((x) => x.ts === ts);
  if (mem) await removeTombstone(contentHash(mem.content));
  return true;
}

// The explicit un-tombstone escape hatch: lifts a rejection recorded by
// `forget`, which has no row left to un-block. Human-only — this is reachable
// from the viewer and deliberately from NO plugin tool, so a session whose
// write was refused cannot clear its own refusal and retry in the same turn.
export async function unrejectMemory(ch: string): Promise<boolean> {
  return removeTombstone(ch);
}

export { addBlock, removeBlock };
