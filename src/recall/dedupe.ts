// Near-duplicate suppression inside a returned window: one deterministic pass
// AFTER ranking.
//
// Skip a candidate whose content-token Jaccard against an already-kept row of
// the same scope reaches the threshold. By default the newest
// copy wins because stale cursors and superseded snapshots can look alike.
// ON by default at 0.8; OPENCODE_MEMORY_DEDUP=0 returns
// the plain top-limit slice, byte-identical to no pass. A value below 0.5 or
// above 1, or one that is not a number, is a misconfiguration and turns the
// pass off.
//
// Guards, each pinned by a test:
// - Compare content tokens only. Type and scope are not tokens: same-scope
//   rows would share two free tokens and short rows would look alike.
// - A pair where exactly one row carries a negation word is never a copy:
//   "force push main" inside "never force push main" reaches Jaccard 0.833 and
//   the wrong copy would survive.
// - A row under MIN_CONTENT content tokens is never suppressed; non-Latin
//   prose tokenises to nothing and there is nothing to compare.
// - A pair whose numeric literals differ is never a copy: short tokens are
//   dropped, so "DB 3" and "DB 4" otherwise share identical token sets.
//
// A clash is not one situation. Either one row corrected the other, or the two
// rows name two things that both hold, and only the first is a copy. A row
// whose tokens are wholly contained in its partner names something the partner
// does not restate, so both are kept and reported as a group; the others still
// collapse to one row. OPENCODE_MEMORY_AMBIGUOUS=0 restores the collapse for
// every class.
//
// Threshold guidance: 0.5-0.7 suppresses merely-related rows and forces the
// window deep into the ranking; 0.8 suppresses near-identical copies only.
// History and measurements: docs/adr/0002.
import { cmpTs } from "../core/cmp-ts.ts";
import type { Memory } from "../store/model/memory.ts";
import type { CorrectionRule } from "./corrections.ts";
import { words } from "./score.ts";

export const DEDUPE_ENV = "OPENCODE_MEMORY_DEDUP";

/**
 * Keeps an additive clash instead of collapsing it. Independent of
 * DEDUPE_ENV: `OPENCODE_MEMORY_DEDUP=0` turns the whole pass off, and this flag
 * only chooses what a clash does when the pass is on.
 */
export const AMBIGUOUS_ENV = "OPENCODE_MEMORY_AMBIGUOUS";

/** Below this, the value is a misconfiguration and the pass stays off. */
export const MIN_THRESHOLD = 0.5;

/** A row with fewer content tokens than this is never compared (§17 floor). */
export const MIN_CONTENT = 4;

/**
 * The default when the flag is unset: 0.8 is the live-replay point that
 * suppresses only near-identical copies (§17) — it touched 17% of calls,
 * never changed top-1, and never dropped a term's last carrier.
 */
export const DEFAULT_THRESHOLD = 0.8;

/**
 * Tokens that reverse a row's meaning. If exactly one row of a candidate pair
 * carries any of them, the rows disagree, and disagreement is not duplication.
 * Only words that survive `words()` (lower-case, length > 2) are listed;
 * contractions split ("don't" yields "don"), which is why "don" appears.
 */
export const POLARITY_WORDS = new Set([
  "never",
  "not",
  "cannot",
  "cant",
  "dont",
  "don",
  "avoid",
  "forbidden",
  "prohibited",
  "banned",
]);

/**
 * Threshold from the environment. Unset or empty means DEFAULT_THRESHOLD (on).
 * `0` means off — the documented escape hatch. An explicit value that is
 * unparsable, < MIN_THRESHOLD or > 1 is a misconfiguration and turns the pass
 * off rather than silently running something the user did not ask for.
 */
export function dedupeThreshold(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env[DEDUPE_ENV];
  if (raw === undefined || raw.trim() === "") return DEFAULT_THRESHOLD;
  const n = Number(raw);
  return Number.isFinite(n) && n >= MIN_THRESHOLD && n <= 1 ? n : 0;
}

/**
 * Whether an additive clash keeps both rows. On unless AMBIGUOUS_ENV says
 * otherwise; only `0`, `off` and `false` disable it, so a typo cannot turn the
 * behavior off by accident the way an unparsable threshold does.
 */
export function ambiguousEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const raw = env[AMBIGUOUS_ENV];
  if (raw === undefined) return true;
  const v = raw.trim().toLowerCase();
  return !(v === "0" || v === "off" || v === "false");
}

export function jaccard(a: Set<string>, b: Set<string>): number {
  let inter = 0;
  const small = a.size <= b.size ? a : b;
  const large = small === a ? b : a;
  for (const t of small) if (large.has(t)) inter++;
  const union = a.size + b.size - inter;
  return union ? inter / union : 0;
}

/** What a near-duplicate clash actually is. */
export type PairClass = "identical" | "addition" | "substitution";

/**
 * Whether one row restates its partner or names something the partner does not.
 * The leftover token sets decide, and the two situations are opposite:
 *
 * - `identical` — nothing left over either way, one row typed twice.
 * - `addition` — one side wholly contained. The rows name different things and
 *   both hold; `build:example-images` tokenises to contain `build`, which is
 *   how a second command reaches 0.82 against the first.
 * - `substitution` — a leftover on each side, read as the same statement
 *   about a changed world, so the older row is stale.
 *
 * Only `addition` is decidable from containment. Its absence is NOT evidence
 * of a correction: two instructions naming two scripts that both exist
 * (`bun run bench:recall` and `bun run bench:write`) also leave a leftover on
 * each side, score 0.882, and the older is dropped. That limitation predates
 * this rule and is recorded in docs/adr/0002; collapsing such a pair is the
 * pass's existing behavior, not something the split introduces.
 *
 * Only token equality, so the short-chunk guard stays load-bearing: "late 0"
 * and "late 1" tokenise alike and read as `identical` here.
 */
export function classifyPair(a: Set<string>, b: Set<string>): PairClass {
  let onlyA = 0;
  for (const t of a) if (!b.has(t)) onlyA++;
  if (onlyA === 0) return a.size === b.size ? "identical" : "addition";
  let onlyB = 0;
  for (const t of b) if (!a.has(t)) onlyB++;
  return onlyB === 0 ? "addition" : "substitution";
}

/**
 * The short tokens `words()` drops (chunks of length <= 2). They are where
 * single-digit facts hide: "Rate limiter reads Redis DB 3." and "...DB 4."
 * have identical token sets and reach Jaccard 1. Timestamped
 * cursor rows — the rows this pass exists to suppress — keep their digit
 * groups inside longer tokens ("15z"), so comparing the dropped chunks only
 * guards real fact changes without touching the cursor case. A pair whose
 * dropped chunks differ is never a copy.
 */
export function droppedChunks(content: string): string[] {
  return content
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter((t) => t.length > 0 && t.length <= 2)
    .sort();
}

/**
 * A row's own tokens: built DIRECTLY from the content and keyword fields.
 * Never from `haystack()` — the identifier tokenizer splits a multi-word scope
 * into its parts, and those parts stand in for content. Any delimiter does it:
 * `auth_token_refresh_policy` and `auth-token-refresh-policy` both yield
 * auth/token/refresh/policy, so a store holding no underscore is not exempt.
 * Deleting only the whole scope/type strings leaves those words standing in
 * for content: two unrelated non-Latin rows in one scope then share a
 * Jaccard-1 metadata vocabulary, clear MIN_CONTENT on scope tokens alone,
 * and dedup hides one.
 */
export function contentTokens(m: Memory): Set<string> {
  const text = m.content + (m.kw?.length ? ` ${m.kw.join(" ")}` : "");
  return new Set(words(text));
}

function hasPolarity(tokens: Set<string>): boolean {
  for (const w of tokens) if (POLARITY_WORDS.has(w)) return true;
  return false;
}

/**
 * A window plus the additive families inside it: rows kept side by side because
 * each names something the others do not restate. A family is a SET, not a pair.
 * With three rows that all overlap, every pair inside them is additive, and one
 * marker per pair prints ten lines for five facts — all repeating the same
 * Action. One line per family says what the reader needs: these rows belong
 * together and none of them supersedes another.
 */
export interface GroupedWindow {
  rows: Memory[];
  groups: Memory[][];
}

/**
 * Finds the row that should hold another row's slot when a query names one
 * file. Two steps, both independent of ranking order:
 *
 * 1. From oldest to newest, an unkeyed row `rule` accepts joins the file's
 *    rows when it is a near-copy of an older one, and takes its priority. A
 *    correction of a correction joins the same way.
 * 2. A row gives up its slot to a stronger copy among the file's rows,
 *    repeatedly, until nothing stronger is left. An unkeyed row that did not
 *    join yields here only to a newer copy. Otherwise the ordinary window
 *    rules decide, so the newest text is not lost to an older exact row that
 *    ranked below a narrow window.
 *
 * Only the file's rows are indexed, by guard, size and token. Two sizes fix
 * how many tokens a copy must share, so it has to appear under one of the few
 * rarest tokens and rows under the others are never compared.
 */
function fileWinners(
  ranked: Memory[],
  threshold: number,
  rule: CorrectionRule,
  priority: Map<Memory, number>,
  pair: {
    tokensOf: (i: number) => Set<string>;
    guardOf: (i: number) => string;
    isCopy: (a: number, b: number) => boolean;
    isAddition: (a: number, b: number) => boolean;
    compare: (a: Memory, b: Memory) => number;
  },
): (i: number, kept: readonly number[]) => number {
  const family = new Set<number>();
  const byGuard = new Map<string, Map<number, Map<string, number[]>>>();
  function* copiesOf(i: number) {
    const bySize = byGuard.get(pair.guardOf(i));
    if (!bySize) return;
    const tokens = [...pair.tokensOf(i)];
    const seen = new Set<number>([i]);
    for (const [size, byToken] of bySize) {
      // Jaccard >= t means sharing t / (1 + t) of both sizes together. The
      // epsilon keeps a rounding error from asking for one token too many.
      const both = tokens.length + size;
      const shared = Math.ceil((threshold * both) / (1 + threshold) - 1e-9);
      if (shared > Math.min(tokens.length, size)) continue;
      const lists = tokens
        .map((token) => byToken.get(token) ?? [])
        .sort((a, b) => a.length - b.length);
      for (const list of lists.slice(0, tokens.length - shared + 1))
        for (const j of list)
          if (!seen.has(j)) {
            seen.add(j);
            if (pair.isCopy(i, j)) yield j;
          }
    }
  }
  const original = (i: number) => {
    const copy = ranked[i]!;
    for (const j of copiesOf(i)) {
      const older = ranked[j]!;
      if (cmpTs(copy.ts, older.ts) > 0 && rule.compatible(older, copy))
        return older;
    }
  };
  const scopes = new Set([...rule.anchors].map((m) => m.scope));
  const members = [...ranked.keys()]
    .filter((i) => {
      const m = ranked[i]!;
      return rule.anchors.has(m) || (scopes.has(m.scope) && rule.supported(m));
    })
    .sort((a, b) => cmpTs(ranked[a]!.ts, ranked[b]!.ts));
  for (const i of members) {
    const m = ranked[i]!;
    if (!rule.anchors.has(m)) {
      const older = original(i);
      if (!older) continue;
      priority.set(m, priority.get(older) ?? 0);
    }
    family.add(i);
    const tokens = pair.tokensOf(i);
    const guard = pair.guardOf(i);
    const bySize = byGuard.get(guard) ?? new Map();
    byGuard.set(guard, bySize);
    const byToken: Map<string, number[]> = bySize.get(tokens.size) ?? new Map();
    bySize.set(tokens.size, byToken);
    for (const token of tokens) {
      const rows = byToken.get(token);
      if (rows) rows.push(i);
      else byToken.set(token, [i]);
    }
  }
  const beats = (j: number, i: number) => {
    const row = ranked[i]!;
    const known = family.has(i) || row.files?.length;
    return (
      pair.compare(ranked[j]!, row) > 0 &&
      (known || cmpTs(ranked[j]!.ts, row.ts) > 0) &&
      !pair.isAddition(i, j)
    );
  };
  return (i, kept) => {
    // Most copies lose to one of the file's rows already in the window. Those
    // have no stronger copy, so that settles them without another lookup.
    for (const k of kept)
      if (family.has(k) && pair.isCopy(i, k) && beats(k, i)) return k;
    for (;;) {
      let best = i;
      for (const j of copiesOf(i))
        if (beats(j, i) && pair.compare(ranked[j]!, ranked[best]!) > 0)
          best = j;
      if (best === i) return i;
      i = best;
    }
  };
}

/**
 * Keep at most `limit` rows from `ranked`, in ranking order, skipping a row
 * when it is a near-copy (same scope, content-token Jaccard >= `threshold`) of
 * a row already kept. A matching file beats a different file, and a
 * specific path beats an uncorroborated basename fallback. Otherwise
 * the newer snapshot wins, including corrections with no file key. With
 * `corrections`, copies of the requested file's rows are settled before the
 * window is filled, so ranking and `limit` cannot decide which one wins. Rows
 * under `MIN_CONTENT` content tokens, pairs that disagree on a negation word,
 * and pairs whose numeric literals differ are never suppressed. `threshold <= 0`
 * returns the plain top-`limit` slice, so the flag-off path costs nothing and
 * cannot reorder.
 *
 * With `groupAdditions` an `addition` clash keeps both rows and is reported in
 * `groups`, because the shorter row names something the longer one does not
 * restate. `groups` carries the rows themselves: a later clash overwrites a
 * slot in the window, and a group keyed on that slot would re-point at
 * whatever landed there.
 *
 * A candidate can win more than one collapse clash at once — a substitution of
 * one kept row and an exact copy of another. It then takes the first slot and
 * vacates the rest, because a row left standing beside the copy that replaced
 * it returns the same text twice and costs a distinct row its slot. The scan
 * only stops at the first clash with grouping off; with grouping on it walks
 * the whole window, so every clash is visible here.
 */
export function dedupeWindowGrouped(
  ranked: Memory[],
  limit: number,
  threshold: number,
  groupAdditions: boolean = ambiguousEnabled(),
  filePriority?: ReadonlyMap<Memory, number>,
  corrections?: CorrectionRule,
): GroupedWindow {
  if (threshold <= 0 || ranked.length <= 1)
    return { rows: ranked.slice(0, limit), groups: [] };
  // Token sets are built lazily and cached per index. Eager tokenization costs
  // 1.7ms/12.5ms/96.4ms at 200/2k/10k candidates on every query recall.
  // Prose-only lookups stop at the window. File hits can require a lookahead.
  const tokenCache = new Map<number, Set<string>>();
  const tokensOf = (i: number): Set<string> => {
    let t = tokenCache.get(i);
    if (t === undefined) {
      t = contentTokens(ranked[i]!);
      tokenCache.set(i, t);
    }
    return t;
  };
  // Scope, negation and dropped chunks must all be equal in a copy. One key
  // per row avoids parsing both texts again for every pair.
  const guardCache = new Map<number, string>();
  const guardOf = (i: number): string => {
    let g = guardCache.get(i);
    if (g === undefined) {
      const { content, scope } = ranked[i]!;
      const chunks = droppedChunks(content).join(" ");
      g = `${hasPolarity(tokensOf(i))} ${chunks}\n${scope}`;
      guardCache.set(i, g);
    }
    return g;
  };
  const isCopy = (a: number, b: number): boolean =>
    ranked[a]!.scope === ranked[b]!.scope &&
    tokensOf(a).size >= MIN_CONTENT &&
    tokensOf(b).size >= MIN_CONTENT &&
    guardOf(a) === guardOf(b) &&
    jaccard(tokensOf(a), tokensOf(b)) >= threshold;
  const isAddition = (a: number, b: number): boolean =>
    groupAdditions && classifyPair(tokensOf(a), tokensOf(b)) === "addition";
  const priority = new Map(filePriority);
  const compare = (a: Memory, b: Memory) => {
    const left = priority.get(a) ?? 0;
    const right = priority.get(b) ?? 0;
    return left - right || cmpTs(a.ts, b.ts);
  };
  const winner =
    corrections &&
    fileWinners(ranked, threshold, corrections, priority, {
      tokensOf,
      guardOf,
      isCopy,
      isAddition,
      compare,
    });
  const kept: number[] = [];
  let next = 0;
  let correction = 0;
  while (next < ranked.length) {
    // File priority can move a correction past the cut even when the newer
    // row only mentions the file in prose. Look ahead for winning copies,
    // retaining the original cursor to refill a slot if two copies collapse.
    const full = kept.length >= limit;
    let i = next;
    if (full) {
      i = Math.max(next, correction);
      if (i >= ranked.length || !priority.size) break;
      if (!correction && !kept.some((k) => priority.has(ranked[k]!))) break;
      correction = i + 1;
      const candidate = ranked[i]!;
      if (
        !kept.some(
          (k) =>
            ranked[k]!.scope === candidate.scope &&
            compare(candidate, ranked[k]!) > 0,
        )
      )
        continue;
    } else {
      next++;
      if (correction && kept.includes(i)) continue;
    }
    if (winner) {
      // Every file row past a full window gets its own turn, so a lookup only
      // matters when this row would take a slot itself.
      if (
        full &&
        !kept.some((k) => compare(ranked[i]!, ranked[k]!) > 0 && isCopy(i, k))
      )
        continue;
      i = winner(i, kept);
      if (kept.includes(i)) continue;
    }
    if (tokensOf(i).size < MIN_CONTENT) {
      if (!full) kept.push(i);
      continue;
    }
    // With grouping off the first clash decides. With grouping on the scan walks
    // every kept row: an additive clash found early in the window can sit next
    // to its own exact copy later in it, and grouping on the first match spends
    // a slot on a duplicate while a distinct row waits outside — the exact loss
    // this pass exists to prevent. A collapse therefore outranks a group.
    let addition = -1; // first clash that names something new
    let collapse = -1; // FIRST clash that is a copy or a correction
    // Every collapse clash the candidate wins, not just the first. A row can
    // beat two kept rows in one pass and the two classes differ: it may be a
    // substitution of one and an exact copy of another. Taking only the first
    // slot leaves the copy it beat standing beside it, so the window returns
    // the same text twice and a distinct row outside never arrives.
    const beaten: number[] = [];
    // Collapse slots emptied because the candidate took their row's meaning.
    const vacated = new Set<number>();
    // One loss is enough to keep the candidate out.
    let outranked = false;
    for (const pos of kept.keys()) {
      const k = kept[pos]!;
      if (!isCopy(k, i)) continue;
      if (isAddition(k, i)) {
        if (addition < 0) addition = pos;
        continue;
      }
      if (!groupAdditions) {
        collapse = pos;
        break;
      }
      if (collapse < 0) collapse = pos;
      if (compare(ranked[k]!, ranked[i]!) >= 0) outranked = true;
      else beaten.push(pos);
    }
    if (full && collapse < 0) continue;
    if (
      collapse < 0 &&
      addition >= 0 &&
      groupAdditions &&
      kept.length < limit
    ) {
      kept.push(i);
    } else if (collapse >= 0) {
      // Decide before any slot changes. A losing candidate must leave
      // every slot intact, including any other rows it beat.
      // A winner takes the FIRST clashing slot, keeping its rank, and every
      // other slot it won is removed so the scan refills it.
      const rides =
        !outranked && compare(ranked[i]!, ranked[kept[collapse]!]!) > 0;
      if (rides) {
        kept[collapse] = i;
        for (const pos of beaten) {
          if (pos !== collapse) vacated.add(pos);
        }
      }
    } else if (addition >= 0) {
      if (compare(ranked[i]!, ranked[kept[addition]!]!) > 0) kept[addition] = i;
    } else kept.push(i);
    // Removed after the branch: `collapse` and `beaten` are positions inside
    // `kept`, and splicing mid-scan would move them.
    for (const pos of [...vacated].sort((a, b) => b - a)) kept.splice(pos, 1);
  }
  const rows = kept.map((i) => ranked[i]!);
  // Families are recomputed from the window instead of accumulated during the
  // pass. A collapse replaces a row in place, so a group recorded earlier can
  // name a row that no longer rides, and a marker pointing at an absent row
  // describes nothing. Recomputing also costs nothing: the window is `limit`
  // rows, so this is a handful of comparisons against cached token sets.
  const groups: Memory[][] = [];
  if (groupAdditions) {
    const adj: number[][] = kept.map(() => []);
    for (let a = 0; a < kept.length; a++)
      for (let b = a + 1; b < kept.length; b++)
        if (isCopy(kept[a]!, kept[b]!) && isAddition(kept[a]!, kept[b]!)) {
          adj[a]!.push(b);
          adj[b]!.push(a);
        }
    // Connected components, in window order. Additivity is not transitive, but
    // a chain of additive rows is one explanation rather than n of them, and
    // the chain is what the reader is looking at. Everything in this block is a
    // POSITION within `kept`, not a row index — the last map is the only place
    // that crosses back, and getting it wrong names a row that was replaced.
    const seen = new Set<number>();
    for (let a = 0; a < kept.length; a++) {
      if (seen.has(a) || adj[a]!.length === 0) continue;
      seen.add(a);
      const stack = [a];
      const fam: number[] = [];
      while (stack.length) {
        const x = stack.pop()!;
        fam.push(x);
        for (const y of adj[x]!)
          if (!seen.has(y)) {
            seen.add(y);
            stack.push(y);
          }
      }
      groups.push(fam.sort((p, q) => p - q).map((pos) => ranked[kept[pos]!]!));
    }
  }
  return { rows, groups };
}

/** The window alone, without the groups. See `dedupeWindowGrouped`. */
export function dedupeWindow(
  ranked: Memory[],
  limit: number,
  threshold: number,
): Memory[] {
  return dedupeWindowGrouped(ranked, limit, threshold).rows;
}
