// Shared store counts for epoch payloads and the chat report.
// Aggregates cover the supplied store. The caller scopes per-row details.
import {
  joinUseWithOutcomes,
  neverRetrieved,
  type HitEntry,
  type TurnOutcome,
  type UseLedger,
} from "../telemetry/ledger.ts";
import type { Memory } from "../store/model/memory.ts";
import { isActive } from "../store/model/predicates.ts";
import type { StoreCounts } from "./payload.ts";

/**
 * A row is an eviction CANDIDATE at this many rides with no clean turn. Five,
 * not two: `recordHits` throttles a row-set to one line per hour, so rides
 * accumulate slowly and a low bar would flag a row that simply rode a bad
 * afternoon.
 */
export const EVICT_MIN_RIDES = 5;

export function summarizeStore(
  rows: Memory[],
  ledger: UseLedger,
  issues: Pick<StoreCounts, "malformed" | "missingContent">,
  /**
   * Rides and gate outcomes for the join. Omitted, the outcome block is
   * absent rather than zero — the caller did not look, which is a different
   * statement from "nothing helped".
   */
  use?: {
    droppedOutcomeWrites?: number;
    rides: HitEntry[];
    outcomes: TurnOutcome[];
    visible?: (row: Memory) => boolean;
  },
): { active: Memory[]; counts: StoreCounts } {
  const active = rows.filter(isActive);
  const counts: StoreCounts = {
    active: active.length,
    superseded: rows.length - active.length,
    open: active.filter((m) => m.status === "open").length,
    scopes: new Set(active.map((m) => m.scope)).size,
    malformed: issues.malformed,
    ...(issues.missingContent ? { missingContent: issues.missingContent } : {}),
    neverRetrieved: neverRetrieved(active, ledger).length,
    ledgerSince: ledger.since,
  };
  if (use) {
    const live = new Map(active.map((m) => [m.ts, m]));
    const candidates: string[] = [];
    const others: string[] = [];
    let visibleCount = 0;
    const limit = 20;
    const joined = joinUseWithOutcomes(use.rides, use.outcomes);
    let rowsMeasured = 0;
    let sumJoined = 0;
    let clean = 0;
    let failAfter = 0;
    let evictCandidates = 0;
    for (const [row, o] of joined) {
      const memory = live.get(row);
      if (!memory) continue;
      const candidate =
        o.joined > 0 && o.rides >= EVICT_MIN_RIDES && o.clean === 0;
      const details = candidate ? candidates : others;
      if (use.visible?.(memory)) {
        visibleCount++;
        if (details.length < limit)
          details.push(
            `    ${row} used=${o.rides} clean=${o.clean} fail_after=${o.failAfter} unknown=${o.rides - o.joined}${candidate ? " (eviction candidate)" : ""}`,
          );
      }
      if (o.joined === 0) continue;
      rowsMeasured++;
      sumJoined += o.joined;
      clean += o.clean;
      failAfter += o.failAfter;
      if (candidate) evictCandidates++;
    }
    const details = [...candidates, ...others].slice(0, limit);
    if (visibleCount > limit)
      details.push(`    … ${visibleCount - limit} more visible rows`);
    counts.useOutcome = {
      ...(details.length ? { details } : {}),
      droppedOutcomeWrites: use.droppedOutcomeWrites,
      rowsMeasured,
      joined: sumJoined,
      clean,
      failAfter,
      evictCandidates,
    };
  }
  return { active, counts };
}
