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
// Why the capture path and not the gate: the only in-path caller of
// runWriteGate is src/runtime/capture.ts, and capture.ts already hosts the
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
// The predicate is monotone and fail-open on the two cases that would otherwise
// cost a fact: a row with no fix-asserting shape is untouched, and a
// fix-asserting row that cites no command has nothing to check against, so it
// is kept. Only a cited command that no PASS run attests is refused. A wrong
// keep costs one redundant row; a wrong refusal costs a fact, and this regex
// runs over model prose, so the escape hatch (OPENCODE_MEMORY_FIX_CLAIM) and
// the append-only bank in test/capture/ are the ratchet.

import { normWs } from "../capture/guided-rules.ts";
import type { ToolResult } from "../core/state.ts";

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
const VERIFY_CUE =
  /\b(?:pass\w*|green|verif\w*|works?|worked|success\w*)\b|\ball\s+(?:tests?|checks?|suites?)\b/i;
const BACKTICK = /`[^`\n]+`/;

/**
 * Which fix-asserting shape the content carries; null when none. Matched over
 * the WHOLE content, not per sentence: a cited command carries dots
 * (`cart.test.ts`), so splitting on sentence punctuation would cut the command
 * in half and separate the fix verb from its verification cue. The refusal still
 * needs an unattested citation, so a loose shape only widens the set of rows
 * that get CHECKED, never the set that gets refused on its own.
 */
export function fixClaimShape(content: string): string | null {
  if (typeof content !== "string") return null;
  if (!FIX_VERB.test(content)) return null;
  if (VERIFY_CUE.test(content) || BACKTICK.test(content))
    return "fix-assertion";
  return null;
}

/**
 * The commands the row cites as its verification: backtick spans that look like
 * a command (contain a space), normalised the same way a ledger arg is. A bare
 * inline-code span (`parseInt`) is not a verification, so it is not cited.
 */
export function citedFixCommands(content: string): string[] {
  const out: string[] = [];
  for (const m of content.matchAll(/`([^`\n]+)`/g)) {
    const cite = normWs(m[1]);
    if (!cite.includes(" ") || out.includes(cite)) continue;
    out.push(cite);
  }
  return out;
}

/**
 * Whole-field membership keys of every PASS run's recorded arg in this
 * session's ledger — the same whole-field discipline the lesson check uses, so
 * a citation must copy a COMPLETE command, never a fragment. Only bash/shell
 * calls vouch: a fix-claim cites a command, and only a shell tool executes
 * commands. A grep/read/edit PASS carries a pattern or path as its arg, and
 * letting those vouch would let the model's own tool calls attest its
 * fix-claims. Same bash/shell pair as src/inject/attribution.ts (BASH_TOOLS).
 */
export function buildAttestedCommands(calls: ToolResult[]): Set<string> {
  const set = new Set<string>();
  for (const c of calls) {
    if (c.status !== "PASS" || !c.arg) continue;
    if (c.tool !== "bash" && c.tool !== "shell") continue;
    set.add(normWs(c.arg).toLowerCase());
  }
  return set;
}

/**
 * The first cited command no PASS run attests, or null when the row is not a
 * fix-claim, cites no command, or every citation is attested. `missing` names
 * the unattested command for the receipt.
 */
export function unverifiedFixClaim(
  content: string,
  attested: Set<string>,
): { missing: string } | null {
  if (fixClaimShape(content) === null) return null;
  const citations = citedFixCommands(content);
  if (citations.length === 0) return null;
  for (const cite of citations) {
    if (!attested.has(cite.toLowerCase())) return { missing: cite };
  }
  return null;
}
