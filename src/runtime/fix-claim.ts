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
// one uncited gap. This module is the predicate; src/runtime/capture.ts owns
// the ledger and the receipt.
//
// Why the capture path and not the gate: the only auto-capture-path caller of
// runWriteGate is src/runtime/capture.ts (remember/update/init also call the
// gate — all outside this rule's documented exclusion), and capture.ts hosts the
// pre-gate provenance filters (lessons, findings, restatement, contradiction)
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
// test run, a typecheck, a lint, a build) vouch, and the key preserves case,
// because test-name filters are case-sensitive: a PASS on `bun test -t cart`
// does not attest `bun test -t Cart`, and a successful `cat` proves nothing
// about a fix. The claim side narrows the same way: a fix verb under a failure
// marker ("the loader reports Cannot resolve module") is a diagnostic, not an
// assertion, and a backticked span holding an operator-only token (`index + 1`)
// is the fix's expression, not a cited command.
//
// The predicate is monotone and fail-open on the two cases that would otherwise
// cost a fact: a row with no fix-asserting shape is untouched, and a
// fix-asserting row that cites no command has nothing to check against, so it
// is kept. Only a cited command that no PASS run attests is refused. A wrong
// keep costs one redundant row; a wrong refusal costs a fact, and this regex
// runs over model prose, so the escape hatch (OPENCODE_MEMORY_FIX_CLAIM) and
// the append-only bank in test/capture/ are the ratchet.

import { normWs } from "../capture/guided-rules.ts";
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

/**
 * Which fix-asserting shape the content carries; null when none. Matched over
 * the WHOLE content, not per sentence: a cited command carries dots
 * (`cart.test.ts`), so splitting on sentence punctuation would cut the command
 * in half and separate the fix verb from its verification cue. The refusal still
 * needs an unattested citation, so a loose shape only widens the set of rows
 * that get CHECKED, never the set that gets refused on its own. A fix verb that
 * only ever appears under a failure marker is a diagnostic, not a claim.
 */
export function fixClaimShape(content: string): string | null {
  if (typeof content !== "string") return null;
  let asserted = false;
  for (const m of content.matchAll(FIX_VERB_ALL)) {
    if (!FAILED_CONTEXT.test(content.slice(0, m.index))) {
      asserted = true;
      break;
    }
  }
  if (!asserted) return null;
  if (VERIFY_CUE.test(content) || BACKTICK.test(content))
    return "fix-assertion";
  return null;
}

/**
 * The commands the row cites as its verification: backtick spans that look like
 * a command (contain a space), normalised the same way a ledger arg is. A bare
 * inline-code span (`parseInt`) is not a verification, so it is not cited; a
 * span with an operator-only token (`index + 1`) is the fix's expression, not a
 * command line, and is not cited either.
 */
const INLINE_OP = /^[+\-*/=<>&|^~!?%]+$/;

export function citedFixCommands(content: string): string[] {
  const out: string[] = [];
  for (const m of content.matchAll(/`([^`\n]+)`/g)) {
    const cite = normWs(m[1]);
    if (!cite.includes(" ") || out.includes(cite)) continue;
    if (cite.split(" ").some((t) => INLINE_OP.test(t))) continue;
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
 * successful `cat` proves nothing. Case is preserved: test-name filters are
 * case-sensitive, so a PASS on `bun test -t cart` must not attest `bun test -t
 * Cart`. BASH_TOOLS is the same named pair src/inject/attribution.ts uses.
 */
export function buildAttestedCommands(calls: ToolResult[]): Set<string> {
  const set = new Set<string>();
  for (const c of calls) {
    if (c.status !== "PASS" || !c.arg) continue;
    if (!c.gateCheck) continue;
    if (!BASH_TOOLS.has(c.tool)) continue;
    set.add(normWs(c.arg));
  }
  return set;
}

/**
 * The first cited command no PASS run attests, or null when the row is not a
 * fix-claim, cites no command, or every citation is attested. `missing` names
 * the unattested command for the receipt. Membership is exact: case preserved.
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
