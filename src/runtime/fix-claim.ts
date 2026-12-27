// fix-claim — the capture-path predicate for prescriptive fix-claims.
//
// The invariant: a row may prescribe a fix only when the verification it cites
// is attested by a passing run the repo itself recorded; rows that do not
// prescribe carry no obligation. Scope is the prescriptive classes only —
// decision and learning rows are checked; pattern/blocker/context rows pass
// through untouched. That narrowing is intentional: fix-claims are scoped to
// prescriptive knowledge, and widening the refusal surface onto classes that
// carry no prescription would cost facts without buying coverage. The store
// already holds this for failure
// lessons and findings ("a lesson must rest on the repo's own verdict, not on
// the model's impression", src/capture/policy.ts); the fix-claim class is the
// one uncited gap. This module is the predicate; src/runtime/candidate-checks.ts
// applies it, and src/runtime/capture.ts owns the ledger and the receipt.
//
// Why the capture path and not the gate: the only auto-capture-path caller of
// runWriteGate is src/runtime/capture.ts (remember/update/init also call the
// gate — all outside this rule's documented exclusion), and candidate-checks.ts
// holds its pre-gate checks (lessons, findings, restatement, contradiction),
// where a citation is checked against the session ledger and the refusal is
// receipt-recorded. A fix-claim is citation-scoped like lessons/findings, not
// tag-scoped like the gate's order rule, so this seam is its natural home.
//
// Three deviations the ticket's wording cannot satisfy inside the path list,
// carried here so the bank and the reader agree on them:
//   1. The refusal is a capture receipt (reason=unverified_fix_claim with a
//      missing= field), NOT a write_blocked gate-audit line. The gate never
//      sees these rows, so criterion 1's "gate audit" is satisfied on the
//      channel lessons/findings already use.
//   2. Coverage is the auto-capture channel only. Manual and imported writes
//      bypass this path, so the order bank's "enforcement follows the row
//      across machines" property does NOT hold for this rule, and the bank must
//      not pin an imported row.
//   3. The evidence log cannot carry this check: gate_check lines record the
//      gate FAMILY only (src/capture/triggers.ts), no command, no test names.
//      The raw command exists only in the in-process, per-session ledger, so a
//      fix citing verification from an earlier session is unverifiable by
//      construction and the check degrades to command-text membership against
//      PASS runs in THIS session.
//
// Attestation is a gate run, verbatim: only bash/shell calls carrying the
// ledger's gateCheck flag (the gate families in src/capture/triggers.ts — a
// test run, a typecheck, a lint, a build) vouch, and the flag alone is not
// enough: the INVOKED runner is checked too, because triggers.ts matches
// /vitest/ and /playwright/ anywhere in the text, so `cat vitest.config.ts`
// carries the flag without running a test. The key preserves case AND
// interior whitespace (ends trimmed only): test-name filters are
// case-sensitive, and `bun test -t "cart total"` and `bun test -t "cart  total"`
// select different tests, so a PASS on one does not attest the other. The
// claim side narrows the same way: a fix verb under a failure marker ("the
// loader reports Cannot resolve module") is a diagnostic, not an assertion;
// a fix verb inside a code span (`resolver.test.ts` matching resolv\w+) is
// the command's own text, so the verb scan runs on prose with the spans
// blanked; a backticked span holding an operator-only token (`index + 1`) is
// the fix's expression, not a cited command; and a span the text reports as
// failing ("Previously `bun test …` failed on old totals") is a failure
// report, not a verification citation — only a command claimed to pass must
// be attested.
//
// The predicate is monotone and fail-open on the two cases that would otherwise
// cost a fact: a row with no fix-asserting shape is untouched, and a
// fix-asserting row that cites no command has nothing to check against, so it
// is kept. Only a cited command that no PASS run attests is refused. A wrong
// keep costs one redundant row; a wrong refusal costs a fact, and this regex
// runs over model prose, so the escape hatch (OPENCODE_MEMORY_FIX_CLAIM) and
// the append-only bank in test/capture/ are the ratchet.

import type { ToolResult } from "../core/state.ts";
import { BASH_TOOLS } from "../inject/attribution.ts";

/** Escape hatch, global like OPENCODE_MEMORY_ORDER (src/gate/gate.ts). */
export const FIX_CLAIM_ENV = "OPENCODE_MEMORY_FIX_CLAIM";

/**
 * The fix-claim rule is ON unless OPENCODE_MEMORY_FIX_CLAIM is off/0/false.
 * Read per call so tests and automation can flip it without a restart — same
 * shape as orderRuleEnabled.
 */
export function fixClaimEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const raw = env[FIX_CLAIM_ENV];
  return !(
    raw === "0" ||
    raw?.toLowerCase() === "off" ||
    raw?.toLowerCase() === "false"
  );
}

// A fix verb in a completion/assertion sense, and a verification cue. Kept as
// narrow subject-keyed shapes, not mood matching: the predicate fires only when
// a fix verb is present AND a verification cue or a backticked command is, so an
// observation that merely mentions "fix" with nothing to verify is not a claim.
const FIX_VERB =
  /\b(?:fix(?:es|ed)?|patch(?:es|ed)?|resolv\w+|remediat\w+|repair\w*)\b/i;
const FIX_VERB_ALL = new RegExp(FIX_VERB.source, "gi");
// A fix verb under a negation or failure marker describes a failure ("the
// loader reports Cannot resolve module cart-utils"), not a fix that happened.
const FAILED_CONTEXT =
  /\b(?:cannot|can\s?not|can't|couldn'?t|could\s+not|won'?t|will\s+not|wouldn'?t|would\s+not|doesn'?t|does\s+not|didn'?t|did\s+not|isn'?t|is\s+not|aren'?t|are\s+not|wasn'?t|was\s+not|weren'?t|were\s+not|shouldn'?t|should\s+not|mustn'?t|must\s+not|fail(?:s|ed|ing)?|failure|errors?|unable)\s+(?:to\s+)?$/i;
const VERIFY_CUE =
  /\b(?:pass\w*|green|verif\w*|works?|worked|success\w*)\b|\ball\s+(?:tests?|checks?|suites?)\b/i;
const BACKTICK = /`[^`\n]+`/;
const BACKTICK_ALL = /`[^`\n]+`/g;

/**
 * Which fix-asserting shape the content carries; null when none. Matched over
 * the WHOLE content, not per sentence: a cited command carries dots
 * (`cart.test.ts`), so splitting on sentence punctuation would cut the command
 * in half and separate the fix verb from its verification cue. The refusal still
 * needs an unattested citation, so a loose shape only widens the set of rows
 * that get CHECKED, never the set that gets refused on its own. A fix verb that
 * only ever appears under a failure marker is a diagnostic, not a claim. The
 * verb and cue scans run on prose with code spans blanked: a verb inside a span
 * (`resolver.test.ts` matching resolv\w+) is the command's own text, not an
 * assertion about the work. BACKTICK tests the ORIGINAL, so blanking cannot
 * drop the citation half of the shape.
 */
export function fixClaimShape(content: string): string | null {
  if (typeof content !== "string") return null;
  const prose = content.replace(BACKTICK_ALL, " ");
  let asserted = false;
  for (const m of prose.matchAll(FIX_VERB_ALL)) {
    if (!FAILED_CONTEXT.test(prose.slice(0, m.index))) {
      asserted = true;
      break;
    }
  }
  if (!asserted) return null;
  if (VERIFY_CUE.test(prose) || BACKTICK.test(content)) return "fix-assertion";
  return null;
}

/**
 * The commands the row cites as its verification: backtick spans that look like
 * a command (contain a space), keyed with the ends trimmed only so interior
 * whitespace survives. A bare inline-code span (`parseInt`) is not a
 * verification, so it is not cited; a span with an operator-only token
 * (`index + 1`) is the fix's expression, not a command line, and is not cited
 * either; and a span the text reports as failing (`…` failed on old totals`)
 * is a failure report, not a verification citation — only a command claimed to
 * pass must be attested.
 */
const INLINE_OP = /^[+\-*/=<>&|^~!?%]+$/;
// A failure report leads the clause right after the span: "failed on old
// totals", "fails, the loader prints". One filler word is allowed ("it
// failed"); further away the span stays cited, because the fail-open side of
// this rule is a wrong refusal, and a distant marker may describe something
// else.
const REPORTED_FAIL = /^\s*(?:\S+\s+)?(?:fail\w*|errored|errors?|crash\w*)\b/i;

/**
 * Membership key for both sides of the check — the cited span and the ledger
 * arg. Trims the ends only: interior whitespace is part of the command, so
 * `bun test -t "cart total"` and `bun test -t "cart  total"` keep distinct
 * keys (a two-space filter selects a different test under a multi-test
 * fixture), while case stays preserved throughout.
 */
function keyOf(s: string): string {
  return s.trim();
}

export function citedFixCommands(content: string): string[] {
  const spans = [...content.matchAll(/`([^`\n]+)`/g)];
  const out: string[] = [];
  for (let i = 0; i < spans.length; i += 1) {
    const m = spans[i];
    if (!m) continue;
    const cite = keyOf(m[1]);
    if (!cite.includes(" ") || out.includes(cite)) continue;
    if (cite.split(" ").some((t) => INLINE_OP.test(t))) continue;
    const next = i + 1 < spans.length ? spans[i + 1] : undefined;
    const gap = content.slice(
      m.index + m[0].length,
      next ? next.index : content.length,
    );
    if (REPORTED_FAIL.test(gap)) continue;
    out.push(cite);
  }
  return out;
}

/**
 * Whole-field membership keys of every PASS run's recorded arg in this
 * session's ledger — the same whole-field discipline the lesson check uses, so
 * a citation must copy a COMPLETE command, never a fragment. Only gate runs
 * vouch: bash/shell calls carrying the ledger's gateCheck flag (the gate
 * families in src/capture/triggers.ts), because a fix-claim cites a
 * verification and only a gate run is the repo's verdict on the work — a
 * successful `cat` proves nothing. The flag alone is not trusted: the INVOKED
 * runner is checked too (see invokesRunner), because triggers.ts matches
 * /vitest/ and /playwright/ anywhere in the text, so `cat vitest.config.ts`
 * carries the flag without running a test. Case and interior whitespace are
 * preserved (keyOf): test-name filters are case-sensitive, and a one-space and
 * a two-space filter select different tests. BASH_TOOLS is the same named pair
 * src/inject/attribution.ts uses.
 */
// The runners a gate invocation starts with. The check is the FIRST real token
// of a shell segment, after env assignments: the word appearing anywhere else
// (a filename, a grep pattern) is not the invoked runner.
const RUNNER =
  /^(?:bunx?|npx|npm|pnpm|yarn|deno|pytest|py\.test|go|make|vitest|playwright|tsc)\b/;

function invokesRunner(arg: string): boolean {
  for (const seg of arg.split(/[;&|\n]/)) {
    for (const tok of seg.trim().split(/\s+/)) {
      if (!tok) continue;
      if (/^[A-Za-z_]\w*=/.test(tok)) continue; // env assignment, not a runner
      if (RUNNER.test(tok)) return true;
      break; // this segment's first real token is not a runner
    }
  }
  return false;
}

export function buildAttestedCommands(calls: ToolResult[]): Set<string> {
  const set = new Set<string>();
  for (const c of calls) {
    if (c.status !== "PASS" || !c.arg) continue;
    if (!c.gateCheck) continue;
    if (!BASH_TOOLS.has(c.tool)) continue;
    if (!invokesRunner(c.arg)) continue;
    set.add(keyOf(c.arg));
  }
  return set;
}

/**
 * The first cited command no PASS run attests, or null when the row is not a
 * fix-claim, cites no command, or every citation is attested. `missing` names
 * the unattested command for the receipt. Membership is exact: case and
 * interior whitespace preserved.
 */
export function unverifiedFixClaim(
  content: string,
  attested: Set<string>,
): { missing: string } | null {
  if (fixClaimShape(content) === null) return null;
  const citations = citedFixCommands(content);
  if (citations.length === 0) return null;
  for (const cite of citations) {
    if (!attested.has(cite)) return { missing: cite };
  }
  return null;
}
