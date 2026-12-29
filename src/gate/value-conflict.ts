// Row-vs-row numeric conflict: a correction must retire the row it
// corrects IN THE DATA, not only in its wording.
//
// A correction from 2150 to 1900 left the store holding both
// values, the correction winning only because a language model happened to
// write "this supersedes the earlier 2150 bps figure" and retrieval happened
// to prefer it. With a 30-day gap the newer
// row wins 10/10 either order; the failure is the same-instant tie (3/10) and
// any retrieval that surfaces the stale row alone. GATE-3 can also block
// a correction as a near-duplicate before either value is compared.
//
// This retires the older row at write time with an explicit `superseded_by`
// pointer, so injection cannot carry the stale value alone — superseded rows
// fail `isInjectable`. It changes no outcome that timestamp resolution had
// already settled (R3c: newer wins 10/10); it makes the win structural.
//
// The guard is threefold, because a retirement destroys nothing but hides the
// row from every future session:
//   1. anchor — both rows must name the SAME symbol token (SCREAMING_CASE or
//      a dotted member). "max_retries is 3" and "timeout is 30" in one scope
//      share no anchor and coexist.
//   2. value — the numbers attached to that anchor must actually disagree
//      (`valuesAgree === false`); "21.5%" and "2150" are one fact restated.
//   3. sentence — with the numbers stripped, the two rows must say the SAME
//      thing. Every non-numeric word
//      outside a closed ignore list (prose glue, copulas) must appear in BOTH
//      rows or in a closed EDITORIAL set — words that narrate the act of
//      correcting ("corrected", "actually", "supersedes") and nothing about
//      the fact. One unmatched content word and the rows coexist.
//      This replaces the old jaccard floor (0.71 let "3 in production" retire
//      "5 in staging") AND the environment dictionary (empty qualifier sets
//      let "3 for tenant Alpha" retire "5 for tenant Beta" — a dictionary can
//      never establish same-context, because the qualifier vocabulary is
//      open: tenants, regions, editions, customers). Same-context is now
//      ESTABLISHED, not looked up: a difference the words cannot explain is
//      a difference in the fact. Retirement requires the correction to be
//      the only thing that changed; anything coexisting is the pre-correction
//      state — both rows inject, retrieval prefers the newer — never a
//      hidden fact.
import { resolve } from "node:path";
import {
  AUTO_CAPTURE_TAG,
  USER_GUIDED_TAG,
  USER_STATED_TAG,
} from "../core/tags.ts";
import { STOPWORDS, tokens } from "../core/tokenize.ts";
import { findConstant, valuesAgree } from "../recall/conflicts.ts";
import type { Memory } from "../store/model/memory.ts";
import { isQuarantined } from "../store/quarantine/quarantine.ts";

export interface ValueConflict {
  /** The live row to retire. */
  ts: string;
  symbol: string;
  /** The number the retiring row asserted. */
  from: string;
  /** The number the incoming row asserts. */
  to: string;
}

type SettingRow = Pick<
  Memory,
  | "content"
  | "original"
  | "tags"
  | "ref"
  | "claim"
  | "klass"
  | "status"
  | "files"
>;

// A near-duplicate normally needs review. Only accept a verbatim user spec
// whose setting now agrees with the working tree. A number merely *near*
// the symbol could instead be a tenant ID, date, or historical example.
function quotedSetting(row: SettingRow) {
  if (
    row.klass !== "spec" ||
    row.status === "open" ||
    isQuarantined(row) ||
    !row.tags?.includes(AUTO_CAPTURE_TAG) ||
    !row.tags.includes(USER_GUIDED_TAG) ||
    row.tags.includes(USER_STATED_TAG) ||
    row.tags.includes("import") ||
    row.original !== row.content
  )
    return;
  const match =
    /^([A-Z][A-Z0-9_]{2,}) is (\d+)( [a-zA-Z]+)([^\d.!?]*\.?)$/.exec(
      row.content,
    );
  if (!match || row.ref !== match[1] || !row.claim) return;
  const [, symbol, value, unit, rest] = match;
  if (row.claim !== value && row.claim !== value + unit) return;
  return { symbol, value, tail: unit + rest };
}

export function confirmsSettingChange(
  incoming: SettingRow,
  prior: Memory,
  plan: ValueConflict[],
  root: string,
): boolean {
  const [change] = plan;
  if (plan.length !== 1 || change?.ts !== prior.ts) return false;
  const a = quotedSetting(prior);
  const b = quotedSetting(incoming);
  if (
    !a ||
    !b ||
    a.symbol !== change.symbol ||
    b.symbol !== change.symbol ||
    a.value !== change.from ||
    b.value !== change.to ||
    a.tail !== b.tail
  )
    return false;
  if (!incoming.files?.length || !prior.files?.length) return false;
  const fact = findConstant(root, change.symbol, "repository");
  if (fact?.value !== change.to) return false;
  const file = resolve(root, fact.file);
  const touched = (path: string) => resolve(root, path) === file;
  return incoming.files.some(touched) && prior.files.some(touched);
}

// How far after a symbol a number may sit and still be that symbol's value.
// Same window as the capture claim check on purpose: one rule for
// "this number belongs to this name".
const WINDOW = 48;

// Words carrying no qualifying information: prose glue (the shared GATE-3
// stopword set) plus copulas/auxiliaries, so "was 3" -> "is now 5" stays one
// correction. "should" stays OUT: desired-vs-actual is a real distinction.
const IGNORE: ReadonlySet<string> = new Set([
  ...STOPWORDS,
  "was",
  "were",
  "be",
  "been",
  "being",
  "am",
  "do",
  "does",
  "did",
  "has",
  "have",
  "had",
]);

// Words that narrate the ACT of correcting without qualifying the fact.
// Closed and small on purpose: every word here says "this replaced something"
// and nothing about WHICH fact. A qualifier can never hide in this set
// because the set names no dimension of the world.
const EDITORIAL: ReadonlySet<string> = new Set([
  "corrected",
  "correction",
  "actually",
  "now",
  "updated",
  "update",
  "previously",
  "earlier",
  "supersedes",
  "superseded",
  "fixed",
  "typo",
  "wrong",
  "incorrectly",
  "mistake",
  "rather",
  "instead",
]);

/**
 * The qualifying content of a row with ONE occurrence removed: the number
 * the given symbol asserts, excised by POSITION before tokenizing. Numbers
 * otherwise STAY: "tenant 101"
 * and "tenant 202" are distinguished only by digits, and a literal skip of
 * the compared value also skipped a qualifier carrying the same literal —
 * "is 3 for tenant 3" lost its tenant when the 3 was skipped globally.
 * Position is the only distinction between "the value being corrected" and
 * "a qualifier that happens to repeat it": the asserted number is the first
 * within WINDOW after the symbol (falling back to before), exactly what
 * symbolValues reads.
 */
function residualTokens(
  content: string,
  excise: readonly [number, number] | undefined,
): { set: Set<string>; list: string[]; full: string[] } {
  const cut = excise
    ? `${content.slice(0, excise[0])} ${content.slice(excise[1])}`
    : content;
  const full: string[] = [];
  const list: string[] = [];
  for (const t of tokens(cut)) {
    const bare = t.replace(/^\.+|\.+$/g, "");
    if (!bare) continue;
    full.push(bare);
    if (!IGNORE.has(bare)) list.push(bare);
  }
  return { set: new Set(list), list, full };
}

/**
 * Guard 3: the correction must be the ONLY thing that changed. Every word
 * one row says and the other does not must be editorial narration; a single
 * content word unique to one row ("production", "tenant", "alpha", "v2",
 * "101") means the rows qualify different facts, and nothing retires.
 *
 * A unique NUMBER is additionally excused when it reads as a citation of
 * the other row's value: it equals the other side's asserted value (sign
 * dropped — tokens() strips signs, so a sign flip retires through the value
 * guard, never here) AND its preceding word is not a content word. "was
 * 2150" cites; "tenant 5" qualifies. That keeps R3's correction shape
 * ("...is 1900 basis points, was 2150." retires 2150) while a swapped pair
 * like "is 3 for tenant 5" / "is 5 for tenant 3" — where each extra number
 * is a qualifier, not a citation — coexists.
 */
function sameSentenceExceptValue(
  a: { set: Set<string>; list: string[]; full: string[] },
  b: { set: Set<string>; list: string[]; full: string[] },
  aAsserted: string,
  bAsserted: string,
): boolean {
  const numeric = (t: string) => /^\d+(?:\.\d+)?$/.test(t);
  const cited = (
    side: { set: Set<string>; list: string[]; full: string[] },
    t: string,
    otherAsserted: string,
  ) => {
    if (!numeric(t) || t !== otherAsserted.replace(/^[-+]/, "")) return false;
    // Adjacency is read on the RAW token stream: "was 2150" cites even
    // though "was" is prose glue, and "tenant 5" qualifies — the filter
    // that serves the comparison would erase exactly this distinction.
    const i = side.full.indexOf(t);
    if (i === 0) return true;
    const prev = side.full[i - 1] ?? "";
    return IGNORE.has(prev) || EDITORIAL.has(prev);
  };
  for (const t of a.set)
    if (!b.set.has(t) && !EDITORIAL.has(t) && !cited(a, t, bAsserted))
      return false;
  for (const t of b.set)
    if (!a.set.has(t) && !EDITORIAL.has(t) && !cited(b, t, aAsserted))
      return false;
  return true;
}

/** Escape a symbol for literal use in a RegExp. */
const reLiteral = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Where the symbol asserts its value: the span of the first number within
 * WINDOW after the symbol (falling back to before), mirroring symbolValues
 * exactly — same search, first symbol match that yields a number.
 */
function assertedValueSpan(
  content: string,
  sym: string,
): [number, number] | undefined {
  const SYMBOL = new RegExp(`\\b${reLiteral(sym)}\\b`, "g");
  let match: RegExpExecArray | null = SYMBOL.exec(content);
  while (match) {
    const afterStart = match.index + match[0].length;
    const after = content.slice(afterStart, afterStart + WINDOW);
    const numAfter = after.match(/[-+]?\d+(?:\.\d+)?/);
    if (numAfter) {
      const at = afterStart + (numAfter.index ?? 0);
      return [at, at + numAfter[0].length];
    }
    const beforeStart = Math.max(0, match.index - WINDOW);
    const before = content.slice(beforeStart, match.index);
    const numBefore = before.match(/[-+]?\d+(?:\.\d+)?/);
    if (numBefore) {
      const at = beforeStart + (numBefore.index ?? 0);
      return [at, at + numBefore[0].length];
    }
    match = SYMBOL.exec(content);
  }
  return undefined;
}

/**
 * The value each symbol in a row asserts: the first number within WINDOW
 * after the symbol (falling back to the first before it). Built per call —
 * a module-level `g` regex carries `lastIndex` between calls, which made the
 * check depend on which row was checked last.
 *
 * The sign is part of the value. An unsigned extractor would incorrectly
 * treat "-5" and "5" as equal.
 */
export function symbolValues(content: string): Map<string, string> {
  const out = new Map<string, string>();
  const SYMBOL =
    /\b([A-Z][A-Z0-9_]{2,}|[A-Za-z_$][A-Za-z0-9_$]*\.[a-z][A-Za-z0-9_$]*)\b/g;
  let match: RegExpExecArray | null = SYMBOL.exec(content);
  while (match) {
    const sym = match[1] ?? "";
    const after = content.slice(
      match.index + match[0].length,
      match.index + match[0].length + WINDOW,
    );
    const before = content.slice(
      Math.max(0, match.index - WINDOW),
      match.index,
    );
    const num =
      after.match(/[-+]?\d+(?:\.\d+)?/)?.[0] ??
      before.match(/[-+]?\d+(?:\.\d+)?/)?.[0];
    if (num !== undefined && !out.has(sym)) out.set(sym, num);
    match = SYMBOL.exec(content);
  }
  return out;
}

/**
 * Which live rows the incoming candidate corrects. The caller passes rows
 * already filtered to the candidate's scope, type-compared here.
 *
 * Guided rows are protected from inferred writes: a captured inference must
 * not bury what the user stated — the user is the stronger claim. A guided
 * candidate may retire anything, including a stale guided row. User-stated
 * provenance extends the same guard: a row the user stated is retired
 * only by another user-stated (or guided) candidate, never by an ordinary or
 * inferred write.
 */
export function valueConflicts(
  candidate: { type: string; content: string; tags?: string[] },
  live: readonly Memory[],
): ValueConflict[] {
  const guided = candidate.tags?.includes(USER_GUIDED_TAG) === true;
  const stated = candidate.tags?.includes(USER_STATED_TAG) === true;
  const mine = symbolValues(candidate.content);
  if (mine.size === 0) return [];
  const out: ValueConflict[] = [];
  for (const m of live) {
    if (m.superseded_by) continue;
    if (m.type !== candidate.type) continue;
    if (
      !guided &&
      !stated &&
      (m.tags?.includes(USER_GUIDED_TAG) || m.tags?.includes(USER_STATED_TAG))
    )
      continue;
    const theirs = symbolValues(m.content);
    if (theirs.size === 0) continue;
    let hit: { symbol: string; from: string } | undefined;
    for (const [sym, val] of theirs) {
      const said = mine.get(sym);
      if (said === undefined) continue;
      if (valuesAgree(said, val) === false) {
        hit = { symbol: sym, from: val };
        break;
      }
    }
    if (!hit) continue;
    // Excise each side's asserted occurrence of the hit symbol's value,
    // then require the rest of the two sentences to match.
    if (
      !sameSentenceExceptValue(
        residualTokens(
          candidate.content,
          assertedValueSpan(candidate.content, hit.symbol),
        ),
        residualTokens(m.content, assertedValueSpan(m.content, hit.symbol)),
        mine.get(hit.symbol) ?? "",
        hit.from,
      )
    )
      continue;
    out.push({
      ts: m.ts,
      symbol: hit.symbol,
      from: hit.from,
      to: mine.get(hit.symbol) ?? "",
    });
  }
  return out;
}
