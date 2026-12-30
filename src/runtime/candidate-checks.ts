// What a mined candidate must pass before the write gate sees it. These checks
// decide and never write: src/runtime/capture.ts records what they refuse, which
// is the only trace of a row the gate never sees. Refused citations are recorded
// as totals, every other refusal as its own line. Every check is monotone: a row
// that does not make the claim a check is about passes untouched.

import {
  type AvailabilityIndex,
  availabilityIndex,
} from "../capture/available.ts";
import { type ClaimHit, claimVerdictFromContent } from "../capture/checked.ts";
import type { citableEvidence } from "../capture/citations.ts";
import { normWs } from "../capture/guided-rules.ts";
import type { CaptureCandidate } from "../capture/prompt.ts";
import { flattenMemoryText } from "../store/sanitize.ts";
import { redactSecrets } from "../store/secrets.ts";
import { unverifiedFixClaim } from "./fix-claim.ts";

/** A refusal's evidence line, without the fields every line of a pass shares. */
export interface RefusalReceipt {
  event:
    | "auto_capture_fix_claim"
    | "auto_capture_restatable"
    | "auto_capture_contradiction";
  fields: Record<string, unknown>;
}

type Citable = Pick<
  ReturnType<typeof citableEvidence>,
  "failureCitations" | "findingCitations"
>;

/**
 * Keeps a row that cites a failure or a finding only when this session recorded
 * it. A lesson about a failure that never happened would ride every later
 * session as an instruction, so the citation is checked against the ledger, not
 * the model's retelling. A row that cites neither is kept.
 */
export function checkCitations(
  candidates: CaptureCandidate[],
  citable: Citable,
) {
  const lessons = { kept: 0, refused: 0 };
  const findings = { kept: 0, refused: 0 };
  const kept = candidates.filter((c) => {
    if (c.failure !== undefined) {
      const cite = normWs(c.failure).toLowerCase();
      const known = cite !== "" && citable.failureCitations.has(cite);
      lessons[known ? "kept" : "refused"]++;
      return known;
    }
    if (c.finding !== undefined) {
      const known =
        c.finding !== null && citable.findingCitations.has(c.finding);
      findings[known ? "kept" : "refused"]++;
      return known;
    }
    return true;
  });
  return { kept, lessons, findings };
}

/**
 * The working tree as one capture pass sees it. Indexing runs `git ls-files` and
 * reads every tracked text file, so it waits for the first candidate that needs
 * it and happens at most once.
 */
export function createAvailabilityTracker(repoDir: string | undefined) {
  let index: AvailabilityIndex | undefined;
  let ms = 0;
  let verdicts = 0;
  return {
    repoDir,
    /** Where the tree already states this content, or null. Counts each match. */
    states(content: string) {
      if (!index) {
        const start = Date.now();
        index = availabilityIndex(repoDir);
        ms = Date.now() - start;
      }
      const match = index.check(content);
      if (match) verdicts++;
      return match;
    },
    /** What was read, for the scan line. All zero when nothing needed the tree. */
    scan() {
      const read = index?.scanned();
      return {
        files: read?.files ?? 0,
        bytes: read?.bytes ?? 0,
        ms,
        tracked: read?.tracked ?? false,
        capped: read?.capped ?? false,
        verdicts,
      };
    },
  };
}

/** The part of the tracker a check may use. */
type Tree = Pick<
  ReturnType<typeof createAvailabilityTracker>,
  "repoDir" | "states"
>;

/**
 * Runs the checks in order and stops at the first refusal. A row that passes
 * returns what the tree says about its number, which decides its tag and its
 * premise certificate.
 */
export function checkCandidate(
  c: CaptureCandidate,
  tree: Tree,
  /** Commands that passed this session, or undefined when the rule is off. */
  passedCommands: Set<string> | undefined,
): { refusal: RefusalReceipt } | { claim: ClaimHit } {
  // A verified session instruction makes no durable claim. In particular
  // it must never supply replayable text to a tree-check refusal receipt.
  if (c.session) return { claim: { verdict: "undecidable" } };
  // First, so a row that both claims a fix and gives an order is recorded as an
  // unverified fix. The gate's order rule never sees it.
  const refusal = unverifiedFix(c, passedCommands) ?? restatement(c, tree);
  if (refusal) return { refusal };
  // The user stated a guided row's number, so only inferred numbers are checked.
  const claim: ClaimHit = c.guided
    ? { verdict: "undecidable" }
    : claimVerdictFromContent(tree.repoDir, c.content);
  if (claim.verdict === "contradicts")
    return { refusal: contradiction(c, claim) };
  return { claim };
}

/**
 * A decision or learning that says a fix works may cite only commands that
 * passed this session. One that cites no command is kept.
 */
function unverifiedFix(
  c: CaptureCandidate,
  passedCommands: Set<string> | undefined,
): RefusalReceipt | undefined {
  if (!passedCommands || (c.type !== "decision" && c.type !== "learning"))
    return;
  const unverified = unverifiedFixClaim(c.content, passedCommands);
  if (!unverified) return;
  return {
    event: "auto_capture_fix_claim",
    fields: {
      type: c.type,
      scope: redactSecrets(c.scope),
      reason: "unverified_fix_claim",
      missing: flattenMemoryText(unverified.missing),
      content: replayable(c.content),
    },
  };
}

/**
 * The next session can read this from the file named in `where`, so storing it
 * buys nothing. The matcher refuses only when the tree states every assertion in
 * the row, and any doubt keeps it: a wrong keep costs one redundant row, a wrong
 * refusal costs a fact. History: docs/adr/.
 */
function restatement(
  c: CaptureCandidate,
  tree: Tree,
): RefusalReceipt | undefined {
  const stated = tree.states(c.content);
  if (!stated) return;
  return {
    event: "auto_capture_restatable",
    fields: {
      type: c.type,
      scope: redactSecrets(c.scope),
      reason: stated.reason,
      where: stated.where,
      // A slice of the candidate, not of the tree, so it is model prose too.
      matched: flattenMemoryText(stated.matched),
      content: replayable(c.content),
      ...(c.guided ? { guided: true } : {}),
    },
  };
}

function contradiction(c: CaptureCandidate, claim: ClaimHit): RefusalReceipt {
  return {
    event: "auto_capture_contradiction",
    fields: {
      type: c.type,
      scope: redactSecrets(c.scope),
      reason: "claim_contradicts_tree",
      where: claim.ref ?? "",
      matched: claim.claim ?? "",
    },
  };
}

/**
 * The whole row, so the evidence line alone can replay a refusal. Flattened
 * because the log writer escapes only quotes, backslashes, newlines, carriage
 * returns and tabs, and any other control character in model prose would reach
 * `memory_evidence` raw. Not done for every field in `scrubFields`, because other
 * evidence lines carry multi-line values. Redacted first: flattening a PEM body
 * would break the pattern that recognises it.
 */
function replayable(content: string): string {
  return flattenMemoryText(redactSecrets(content));
}
