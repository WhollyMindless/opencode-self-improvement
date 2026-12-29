// One-time repair for rows stored before screened init's writes.
//
// made `/repo-init` run the injection screen over the rows it writes, so a
// checkout sitting in a directory named `eval (x)` now gets its command memories
// tagged `quarantine`. That covers writes made after it shipped. A store that
// already holds an untagged poisoned row keeps it, and re-running init cannot
// fix it: GATE-3's exact-duplicate check compares type and content, so the new
// quarantined candidate collapses into the old untagged row. `force: true` does
// not help either — force skips the stamp check, not the dedup.
//
// So init scans what it can read and re-tags the hits. Each re-tag is a normal
// gated write that replaces the row it names (`supersedesTs`) — the one shape
// GATE-3 reads as a metadata edit rather than a duplicate. Nothing is deleted:
// the old row survives superseded, and every replacement emits its own
// `write_promoted` audit line.
import { isDeepStrictEqual } from "node:util";
import { CODE_CHECKED_TAG } from "../core/tags.ts";
import { runWriteGate, type GateContext } from "../gate/gate.ts";
import { markSuperseded } from "../store/files/supersede.ts";
import { normalizeVerify } from "../store/files/append.ts";
import { loadAll } from "../store/files/load.ts";
import {
  type Memory,
  normalizeConflictFields,
  normalizeFiles,
  normalizeKeywords,
  normalizeOriginal,
} from "../store/model/memory.ts";
import { isActive } from "../store/model/predicates.ts";
import { isVisibleTo } from "../store/model/visibility.ts";
import {
  isQuarantined,
  quarantineCandidate,
} from "../store/quarantine/quarantine.ts";

/**
 * Writes one init run may make. A pathological store (an injection-shaped
 * directory name plus a thousand rows quoting it) must not turn one `/repo-init`
 * into a thousand full-file publishes. The remainder is reported, never hidden.
 */
export const MAX_RETAGS_PER_RUN = 100;

export interface RetagResult {
  /** Active rows the caller could read. */
  scanned: number;
  /** Rows replaced by a tagged twin AND retired. */
  retagged: number;
  /** Hits the gate refused; they stay active and untagged. */
  blocked: number;
  /** Promoted, but the retirement did not land (another supersession won). */
  partial: number;
  /** Promoted with a fallen `write_promoted` audit line. */
  unaudited: number;
  /** Hits left unprocessed because the per-run bound was reached. */
  remaining: number;
  /** Rows GATE-2 retired as a side effect of these writes. Never hidden. */
  collateral: string[];
  /**
   * Retirement attempts that REJECTED (lock contention) rather than returning
   * false. The replacement is durable; the original is not.
   * Counted in `partial`, named here.
   */
  failures: string[];
}

export function emptyRetag(): RetagResult {
  return {
    scanned: 0,
    retagged: 0,
    blocked: 0,
    partial: 0,
    unaudited: 0,
    remaining: 0,
    collateral: [],
    failures: [],
  };
}

/**
 * The row as it should be written again: identical prose and metadata, plus the
 * tags the screen asked for.
 *
 * Every field is copied on purpose. A repair that quietly dropped the verbatim
 * quote (`original`) or the contradiction fields would close one boundary and
 * break another, and `repo` is carried so a global row stays global while a
 * repository row stays in its own repository — an edit must never move a row's
 * visibility. The gate mints a new identity. Storage coordinates and
 * retirement markers belong to the old row.
 */
type RetagFields = Omit<
  Memory,
  "ts" | "file" | "index" | "superseded_by" | "reason"
>;

function reTagged(row: Memory, tags: string[]) {
  return {
    type: row.type,
    scope: row.scope,
    content: row.content,
    issue: row.issue,
    kw: row.kw,
    files: row.files,
    verify: row.verify,
    ref: row.ref,
    claim: row.claim,
    klass: row.klass,
    original: row.original,
    status: row.status ?? "settled",
    repo: row.repo ?? "global",
    repoPath: row.repo ? row.repoPath : undefined,
    tags,
  } satisfies Record<keyof RetagFields, unknown>;
}

/**
 * Re-tag rows that match the injection screen but do not carry the tag.
 *
 * Reach is exactly what the caller can read — this repository's rows plus global
 * rows. Another repository's rows are not this caller's to rewrite.
 */
export async function retagQuarantinedRows(
  ctx: GateContext,
): Promise<RetagResult> {
  const out = emptyRetag();
  const rows = (await loadAll()).filter(
    (m) =>
      isActive(m) &&
      !isQuarantined(m) &&
      (ctx.reader ? isVisibleTo(m, ctx.reader) : true),
  );
  out.scanned = rows.length;
  const hits: Memory[] = [];
  for (const row of rows) {
    // quarantineCandidate returns the same object when nothing matches.
    if (quarantineCandidate(row) !== row) hits.push(row);
  }
  if (hits.length > MAX_RETAGS_PER_RUN)
    out.remaining = hits.length - MAX_RETAGS_PER_RUN;
  for (const row of hits.slice(0, MAX_RETAGS_PER_RUN)) {
    const tagged = quarantineCandidate(row);
    const durable: string[] = [];
    // A certificate-backed row earns its marker again at render time. If
    // append rejects a missing certificate, no stale marker can survive.
    const tags = tagged.tags ?? [];
    const replacement = reTagged(
      row,
      row.verify ? tags.filter((tag) => tag !== CODE_CHECKED_TAG) : tags,
    );
    // Compare against what append can store, including on a retry while a
    // certificate is unavailable. Append still validates at the write boundary.
    const conflict = normalizeConflictFields(replacement);
    const stored = {
      ...replacement,
      kw: normalizeKeywords(replacement.kw),
      files: normalizeFiles(replacement.files),
      verify: normalizeVerify(replacement.verify),
      original: normalizeOriginal(replacement.original),
      ref: conflict.ref,
      claim: conflict.claim,
      klass: conflict.klass,
    };
    const outcome = await runWriteGate(replacement, {
      ...ctx,
      supersedesTs: row.ts,
      isRetagTwin: (other) =>
        isActive(other) &&
        isDeepStrictEqual(reTagged(other, other.tags ?? []), stored),
      durable,
    });
    // The gate can retire stale rows even when it blocks this write.
    // The explicit retirement below is part of the repair itself.
    for (const ts of durable)
      if (ts !== row.ts && !out.collateral.includes(ts))
        out.collateral.push(ts);
    if (outcome.action !== "promoted" && outcome.action !== "collapsed") {
      // Blocked: the untagged row stays exactly as it was, and the operator
      // has to hear that rather than read a clean repair.
      out.blocked++;
      continue;
    }
    // Two ways the unsafe original survived.
    // (a) COLLAPSED is not "nothing happened" here — it means a quarantined
    //     twin from an earlier interrupted repair is already durable, and the
    //     only missing step is retiring the original. Refusing to act on the
    //     collapse left the row unquarantined forever (retagged=0, blocked=1
    //     on every retry). The gate checks the replacement fields as well
    //     as the prose before treating a previous copy as complete.
    // (b) markSuperseded can REJECT (lock contention), not just return false.
    //     The twin is durable either way, so the failure lands in `partial`
    //     with its reason instead of escaping as if nothing was written —
    //     the lesson, applied to the repair path.
    const successor =
      outcome.action === "collapsed" ? outcome.collapsedWith : outcome.ts;
    if (successor === undefined) {
      out.blocked++;
      continue;
    }
    let retired = false;
    try {
      retired = await markSuperseded(row.ts, {
        superseded_by: successor,
        reason: "init",
        symbol: row.ts,
        from: row.ts,
        to: successor,
      });
    } catch (err) {
      out.failures.push(
        `${row.ts}: ${err instanceof Error && err.message ? err.message : String(err)}`,
      );
    }
    if (!retired) {
      // The replacement IS durable. Name which half did not land, in the shape
      // memory_update uses, instead of counting a clean re-tag.
      out.partial++;
      continue;
    }
    out.retagged++;
    if (outcome.evidenceError !== undefined) out.unaudited++;
  }
  return out;
}
