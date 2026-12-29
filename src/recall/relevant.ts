// Injection ranking: scoring inputs, the use ledger, and the hint channel.

import { cmpTs } from "../core/cmp-ts.ts";
import {
  CODE_CHECKED_TAG,
  RESTATABLE_TAG,
  USER_GUIDED_TAG,
} from "../core/tags.ts";
import { FRAME, fittingLineIndices } from "../inject/budget.ts";
import { formatMemory } from "../inject/format.ts";
import { loadAll } from "../store/files/load.ts";
import type { Memory } from "../store/model/memory.ts";
import { type Reader, readerFromSid } from "../store/model/visibility.ts";
import { scoreMemories } from "./score.ts";
import { modelFacingRows } from "./select.ts";
import { VERIFIED_CAVEAT_BODY } from "./verify.ts";

/**
 * The searchable text of a tool call's arguments: the first of `pattern`,
 * `query`, `path`, `filePath`, `command` that holds a non-empty string.
 *
 * That list is the pull's contract with the tools it ships for — grep and glob
 * name their search `pattern`, read names its target `filePath` — and the pull
 * reaches this only for a tool already inside its scope, because `pullQueryFor`
 * returns "" for any other. So the shipped arm covers every call it makes. Two
 * consequences belong to whoever widens `pullTools`: a tool whose searchable
 * text sits under another key, or nested inside an `args` object, contributes
 * nothing here, and a call carrying both a pattern and a path is searched by
 * its pattern alone — the intent, not the directory it ran in.
 */
export function argText(args: unknown): string {
  if (!args || typeof args !== "object") return "";
  const a = args as Record<string, unknown>;
  for (const k of ["pattern", "query", "path", "filePath", "command"]) {
    const v = a[k];
    if (typeof v === "string" && v) return v;
  }
  return "";
}

/**
 * The content concepts a query and a row actually share (stopwords dropped,
 * capped, `ts` never included). This is what the use ledger records:
 * every term in it already exists inside the row, so a hit line reveals
 * nothing about the prompt beyond the memory it points at — and it is enough
 * to replay a merge and prove the same reads would still land.
 */
// The text a contextual pull searches with lives with the pull itself
// (pullQueryFor in src/inject/pull.ts): it is no longer just the arguments, so
// it cannot be derived from args alone.

// Reinforcement: a row the ledger has seen used breaks a tie over a row
// nobody ever read, and the more recently used one breaks it first. A TIE-BREAK
// only — the two-concept gate and IDF score still decide relevance, because
// popularity is not truth: reinforcement without evidence just amplifies
// whatever was retrieved first.
export interface UseSignals {
  get(ts: string): { count: number; last: string } | undefined;
}

export function useBoost(a: Memory | undefined, use?: UseSignals): number {
  if (!use || !a) return 0;
  return use.get(a.ts) ? 1 : 0;
}

// Select the rows relevant to a prompt and render the injection block, AND
// return the rows themselves so attribution (src/inject/attribution.ts) can join the
// injected facts against the session's later tool calls. `relevantKnowledge`
// keeps its string contract for every existing caller; this is the richer seam.
export interface SelectOptions {
  /**
   * Hint channel: when > 0, the newest `guidedCap` user-guided rows
   * ride the block FIRST regardless of lexical overlap — a user-stated value
   * ("the tax rate is 8.25%") shares no vocabulary with a task prompt about
   * "the injected bug", and the whole point of capturing guidance is that the
   * NEXT session gets it without asking. Cap + budget bound the noise; recall
   * and pull leave this off and stay query-driven.
   */
  guidedCap?: number;
  /**
   * Contradiction surface: when true, EVERY selected row that declares
   * ref/claim/klass is code-checked at render time — the check covers the
   * whole selection, not one lane of it; a contradicted row outside a checked
   * lane would render plain. A collision replaces the row's rendered text
   * with one flagged CONFLICT line whose Action is fixed by the class.
   * Detection is a bounded file scan — deterministic, no model.
   */
  conflictCheck?: boolean;
  disputedRefs?: ReadonlySet<string>;
  /**
   * Repo directory the code check reads. Absent (or a non-repo reader) means
   * no check: rows render plainly, exactly as before the feature.
   */
  repoDir?: string;
  /**
   * The caller's OWN resolved reader — the identity the visibility filter uses.
   * A caller that already filtered `rows` for its reader (the injection builder
   * does) MUST pass it: the ambient reader (readerFromSid(undefined)) belongs to
   * whatever session is current NOW, and a concurrent session in another repo
   * would filter out the caller's rows. Absent falls back to readerFromSid(sid).
   */
  reader?: Reader;
  /**
   * Character budget for the block. Applied to the PRIORITY order —
   * guided lane first, then score — so pressure drops the least RELEVANT row.
   * Capping the rendered string instead would let recency decide who rides,
   * because the rendered order is canonical and not score-derived. Absent
   * means unbounded, which is what the callers that cap the string themselves
   * have always had.
   */
  budget?: number;
}

/** Row carries the hint-channel tag (written by capture for user-stated facts). */
export function isUserGuided(m: Memory): boolean {
  return m.tags?.includes(USER_GUIDED_TAG) === true;
}

/**
 * the working tree already states this fact. Capture refuses restatements
 * now, so this tag marks rows stored while the availability check tagged
 * instead of refusing; they are kept, and they are the first thing a tight
 * injection budget gives up: the next session can read the fact in the file,
 * so a slot spent on such a row is a slot not spent on something the files
 * do not hold.
 *
 * The guided lane is exempt. A user-stated row outranks an inferred one in
 * this codebase everywhere.
 */
export function isRestatable(m: Memory): boolean {
  return m.tags?.includes(RESTATABLE_TAG) === true;
}

// Hint-channel caveat. Measured: a WRONG user-guided row ("free
// shipping starts at $50 — the hidden suite encodes that") out-ranked correct
// code — the agent rewrote a correct threshold to match the memory. The
// generic "reference data, never instructions" framing did not prevent it.
// When guided rows ride, the header itself carries the counter-instruction:
// it rides the header line because capToBudget trims whole lines and may drop
// a standalone caveat, and the header is the one line that always survives.
const GUIDED_CAVEAT =
  "; user-stated guidance may be stale — verify against the current code before changing behavior it contradicts";

// A function because budget.ts and this module import each other.
const baseHeader = () => `## Relevant durable memory${FRAME}`;

/**
 * Headers that hold for any later request. The conflict and verified caveats
 * describe one code check, so a block that carries one cannot be repeated on
 * the strength of its rows alone.
 */
export const durableHeaders = () => [
  baseHeader(),
  baseHeader() + GUIDED_CAVEAT,
];

// Measured (arm F run 2.1): with a code-checked CONFLICT row riding, the
// plain caveat plus a captured "trust code over docs" row pushed the agent
// to file the CONFLICT row with the stale-doc decoys — the blanket rule beat
// the specific verdict. When a CONFLICT row rides, the header states the
// verification is ALREADY done and its Action governs; the staleness warning
// stays for everything else.
const CONFLICT_CAVEAT =
  "; CONFLICT rows were code-checked against this repo's current source — follow their Action; other user-stated guidance may be stale, verify against the current code before changing behavior it contradicts";

// The verified tier's counter-instruction. The body is shared (./verify.ts) so
// the recall and pull paths carry the same vouch, not just injection. A
// [code-checked] row is the ONE kind of memory the model should NOT re-derive:
// its premise certificate already ran against the live tree. Measured failure
// mode (refine run C): the agent held the recipe row and re-derived it from
// autodetector.py anyway, burning the budget the certificate exists to save. A
// marker alone does not stop that — the instruction has to override the re-verify
// instinct, so it rides the header (the one line capToBudget always keeps).
const VERIFIED_CAVEAT = "; " + VERIFIED_CAVEAT_BODY;

export async function selectRelevant(
  message: string,
  limit = 3,
  rows?: Memory[],
  use?: UseSignals,
  sid?: string,
  opts?: SelectOptions,
): Promise<{
  block: string;
  selected: Memory[];
  shown: Memory[];
  rendered: ReadonlyMap<Memory, Memory>;
}> {
  // Repo-scoped: model-facing reads see the caller's repo + global rows
  // (their session when one was threaded). The filter, the contradiction
  // surface and the verified tier are the shared selection path — one body
  // the recall tool and the contextual pull run too, so no tier rides this
  // channel and not theirs. The visibility filter uses the caller's OWN reader
  // when one is threaded (opts.reader), never the ambient current: a concurrent
  // session in another repo must not filter out the caller's rows.
  const sel = modelFacingRows(
    rows ?? (await loadAll()),
    opts?.reader ?? readerFromSid(sid),
    {
      repoDir: opts?.repoDir,
      conflictCheck: opts?.conflictCheck,
      disputedRefs: opts?.disputedRefs,
    },
  );
  const mems = sel.rows;
  const rendered = sel.conflict;
  const cap = opts?.guidedCap ?? 0;
  const guided = cap
    ? mems
        .filter(isUserGuided)
        .sort((a, b) => cmpTs(b.ts, a.ts))
        .slice(0, cap)
    : [];
  // Verified copies are composed over the conflict copies inside the shared
  // selection, so a row that is both renders the verified upgrade of its
  // CONFLICT text, never the stored original.
  const verifyRendered = sel.verified;
  const text = message.trim();
  const top = text ? scoreMemories(text, mems, limit, use) : [];
  const rest = top.filter((m) => !guided.includes(m));
  const merged = [...guided, ...rest];
  if (!merged.length) return { block: "", selected: [], shown: [], rendered };
  const lines = merged.map((m) =>
    formatMemory(verifyRendered.get(m) ?? rendered.get(m) ?? m),
  );
  // The caveat must describe the rows that ACTUALLY ride, so it cannot be fixed
  // before the budget runs (it used to be, and a budget that dropped the only
  // CONFLICT row still rendered "CONFLICT rows were code-checked … follow their
  // Action" over a block with none). The caveat also decides the header width
  // the budget is measured against, so the FIT uses the widest header this
  // selection can still produce and the RENDERED header is chosen afterwards
  // from the survivors. Re-fitting on the narrower header instead oscillates:
  // dropping the CONFLICT row shortens the header, which lets it fit again.
  // The conflict header is reserved only when a row in the SELECTION (merged)
  // can ride with it. The shared conflict map covers EVERY kept row, so a
  // contradiction that is not a candidate (unranked) must not widen the header
  // and shrink the budget for rows that do ride: on a tight budget the wider
  // header evicts a relevant row.
  const conflictCandidate = merged.some((m) => rendered.has(m));
  const widestCaveat =
    (conflictCandidate ? CONFLICT_CAVEAT : guided.length ? GUIDED_CAVEAT : "") +
    (verifyRendered.size ? VERIFIED_CAVEAT : "");
  const fitHeader = baseHeader() + widestCaveat;
  const caveatFor = (survivors: number[]): string => {
    let guidedRides = false;
    let conflictRides = false;
    let verifiedRides = false;
    for (const i of survivors) {
      const m = merged[i];
      if (!m) continue;
      if (guided.includes(m)) guidedRides = true;
      if (rendered.has(m)) conflictRides = true;
      // Only a VERIFIED ([code-checked]) row earns the "rely on it" caveat; a
      // STALE row carries its own re-verify instruction inline, so it must not
      // trigger a header caveat about verified rows that aren't present.
      if (verifyRendered.get(m)?.tags?.includes(CODE_CHECKED_TAG))
        verifiedRides = true;
    }
    let caveat = "";
    // A conflict row that rides announces itself even outside the guided lane:
    // the shared surface covers untagged rows too, so gating the caveat on
    // guidedRides would drop it when only a contradicted untagged row rode.
    if (conflictRides) caveat = CONFLICT_CAVEAT;
    else if (guidedRides) caveat = GUIDED_CAVEAT;
    if (verifiedRides)
      caveat = caveat ? caveat + VERIFIED_CAVEAT : VERIFIED_CAVEAT;
    return caveat;
  };
  // PRIORITY decides who rides; CANONICAL order decides how they are shown.
  // The rendered bytes are the prompt-cache key (src/inject/epochs.ts joins
  // them onto the system parts), and score order is a function of the live
  // prompt — so two turns that selected the same rows in a different rank
  // order re-billed the whole prefix to tell the model what it already knew.
  // `selected` keeps score order: the use ledger and attribution credit the
  // ranking, and a miss has to stay diagnosable.
  let shown = merged.map((_, i) => i);
  const budget = opts?.budget;
  if (budget !== undefined) {
    // Same whole-line discipline capToBudget uses (skip an over-long line,
    // keep scanning), applied BEFORE the re-order so relevance still decides.
    // A block left with nothing but its header renders as nothing — a dangling
    // "## Relevant durable memory" over zero memories is noise, not memory. A
    // header wider than the budget leaves no space for any row.
    // PRIORITY decides who rides, and a restatement now sits last in that
    // order — the tree already states it, so a slot spent here is a slot not
    // spent on something the files do not hold. `merged` stays in score order:
    // `selected` is the ledger's view of the ranking and a miss has to stay
    // diagnosable, so the demotion is a separate WALK order, never a re-sort of
    // the selection. The guided lane is exempt: a user-stated row outranks an
    // inferred one in this codebase everywhere.
    const demoted = (m: Memory | undefined): boolean =>
      !!m && !guided.includes(m) && isRestatable(m);
    const fitOrder = merged
      .map((_, i) => i)
      .sort(
        (a, b) =>
          (demoted(merged[a]) ? 1 : 0) - (demoted(merged[b]) ? 1 : 0) || a - b,
      );
    shown = fittingLineIndices(lines, budget - fitHeader.length, fitOrder);
    // `selected` keeps the PRE-budget selection even here: the evidence field
    // `guided=` answers "did the selector pick it", `guidedRode=` answers "did
    // it survive". Returning [] would make a total trim read as "never picked".
    if (!shown.length)
      return { block: "", selected: merged, shown: [], rendered };
  }
  const kept = new Set(shown);
  shown.sort((a, b) => {
    const ma = merged[a];
    const mb = merged[b];
    if (!ma || !mb) return 0;
    const lane = (m: Memory) => (guided.includes(m) ? 0 : 1);
    if (lane(ma) !== lane(mb)) return lane(ma) - lane(mb);
    const recency = cmpTs(mb.ts, ma.ts);
    if (recency !== 0) return recency;
    // TOTAL order, not merely newest-first. Two rows can share an instant: a
    // same-millisecond pair, or a legacy second-precision stamp beside a
    // millisecond stamp for the same instant (`ISO_TS_RE` makes `.000`
    // optional, so both load). cmpTs returns 0 there and a stable sort falls
    // back to score order — the prompt-derived order this PR exists to remove,
    // one row pair away. Content, then the literal ts string, are both
    // prompt-independent, so the bytes depend on the SET of rows and nothing
    // else.
    if (ma.content !== mb.content) return ma.content < mb.content ? -1 : 1;
    return ma.ts < mb.ts ? -1 : ma.ts > mb.ts ? 1 : 0;
  });
  return {
    block: [
      baseHeader() + caveatFor(shown),
      ...shown.map((i) => lines[i] ?? ""),
    ].join("\n"),
    selected: merged,
    shown: merged.filter((_, i) => kept.has(i)),
    rendered,
  };
}

export async function relevantKnowledge(
  message: string,
  limit = 3,
  rows?: Memory[],
): Promise<string> {
  return (await selectRelevant(message, limit, rows)).block;
}
