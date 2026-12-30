// attest — decides whether a guided candidate has earned the hint channel.
//
// `user-guided` is not a description, it is a grant: the newest guided rows ride
// EVERY later session's injection prefix whether or not that session's prompt
// mentions them, ahead of the lexically-relevant picks, and exempt from the
// budget demotion applied to rows the working tree already states. Every later
// session pays for the slot in prompt bytes and in a prompt-cache miss.
//
// What grants it today — the capture model emitted `guided: true` and the row's
// verbatim quote occurs in one of the user's turns — admits every sentence a
// session contains, because a task brief IS a user turn. Boilerplate written for
// a harness ("trust the code's invariants over the docs") passes it unchanged:
// the user did type those words, and no later session can check them against
// anything. Provenance that nothing can contradict is exactly the shape a wrong
// row needs in order to always ride.
//
// So the tag is earned by CHECKABILITY, not by attribution. A guided row keeps
// it when it carries a handle a later session can verify outside the prose:
//
//   - a value. Numbers in the distilled prose and claim must also occur
//     in the user's words, regardless of the model's classification.
//   - a name the session used. One of the candidate's declared retrieval
//     keywords appears in the tool ledger, so the convention was exercised, not
//     merely asserted. "we use bun here" is confirmable by a `bun` command;
//     "trust the code over the docs" is confirmable by nothing, which is the
//     reason it should not hold a slot every later session pays for.
//
// Undecidable means kept, in both directions:
//   - a candidate that declared no keywords cannot be disproved, and keywords
//     are optional in the capture contract, so demanding them would demote every
//     row whose wording the model judged self-explanatory;
//   - a keyword that happens to appear in an unrelated tool call keeps a tag it
//     did not earn, which is today's behaviour, not a new defect.
// The asymmetry is deliberate. A wrong demotion costs one row its always-ride
// lane; the row is still stored, still recalled by relevance, and the next pass
// can grant the tag again. A wrong grant costs every later session and puts an
// unchecked sentence in the lane this store has measured being obeyed over the
// code.
import { claimKey } from "../core/claim-key.ts";
import { userSpecified } from "./spec-source.ts";
import type { CaptureCandidate } from "./prompt.ts";

/** One ledger entry, as the session state records it. */
export interface LedgerEntry {
  tool: string;
  cmd?: string;
  arg?: string;
}

/**
 * The ledger as one lower-cased haystack: the tool that ran, the command, and
 * the argument that identified its target. Output text is deliberately absent —
 * a tool that READ a file containing the sentence would otherwise vouch for the
 * sentence, and reading is not exercising a convention.
 *
 * Total: junk entries are skipped, never a throw.
 */
export function ledgerText(calls: readonly LedgerEntry[]): string {
  if (!Array.isArray(calls)) return "";
  const parts: string[] = [];
  for (const c of calls) {
    if (!c || typeof c !== "object") continue;
    for (const v of [c.tool, c.cmd, c.arg]) {
      if (typeof v === "string" && v.trim()) parts.push(v.trim().toLowerCase());
    }
  }
  return parts.join(" ");
}

/** Cheap screen for a possible number, including digits in names. */
export function statesValue(text: string): boolean {
  return /\d/.test(text);
}

// Keep version strings, numeric suffixes and unfamiliar forms such as
// 0x83 intact. A shared prefix is not evidence for a different number.
function values(text: string): string[] {
  // Use the same spacing for a turn and its normalized quote.
  // Grouping separators and currency markers belong to the literal.
  const literals = text
    .replace(/\s+/g, " ")
    .match(
      /(?<![\w.])[+−-]?(?:\p{Sc} *)?v?(?:\d{1,3}(?:[, ]\d{3}(?!\d))+|\d+|\.\d+)\w*(?:(?:\.{1,2}|[+-])\w+)*(?: *%| +percent\b)?/giu,
    );
  return (literals ?? []).map((s) =>
    s.replace(/[ ,]/g, "").replace(/percent$/i, "%"),
  );
}

// A model may expand "30s" to "30 seconds". Allow a bare number
// on either side without treating "30ms" and "30s" as interchangeable.
function quantity(value: string): string | undefined {
  return /^([+-]?\d+(?:\.\d+)?)(?:ms|s|min|h|KB|MB|GB|px)$/i.exec(value)?.[1];
}

// Accept equivalent decimal and percentage spellings only when one
// explicitly says percent. Keep currencies and version numbers literal.
function includesValues(text: string, proposed: string[]): boolean {
  const source = new Set(values(text));
  const missing = proposed.filter((v) => !source.has(v));
  if (!missing.length) return true;
  const quantities = new Set<string>();
  const decimals = new Set<string>();
  const percentages = new Set<string>();
  for (const v of source) {
    if (/\p{Sc}/u.test(v)) continue;
    const bare = quantity(v);
    if (bare) quantities.add(bare);
    (v.endsWith("%") ? percentages : decimals).add(claimKey(v, false));
  }
  return missing.every((v) => {
    if (/\p{Sc}/u.test(v)) return false;
    const bare = quantity(v);
    if (bare) return source.has(bare);
    if (quantities.has(v)) return true;
    const key = claimKey(v, false);
    return percentages.has(key) || (v.endsWith("%") && decimals.has(key));
  });
}

// Check the fields independently so prose starting with "percent" cannot
// change the meaning of a preceding claim. Specifications additionally
// need a direct declaration. A class or keyword cannot supply a value.
export function guidedValues(
  candidate: CaptureCandidate,
  userText: string,
  quote?: string,
): "unsupported" | "supported" | "none" {
  const proposed = [
    ...values(candidate.claim ?? ""),
    ...values(candidate.content),
  ];
  if (!proposed.length) return "none";
  return (!quote || includesValues(quote, proposed)) &&
    includesValues(userText, proposed)
    ? "supported"
    : "unsupported";
}

// Word-boundary test on a haystack with no `\b`: `_` is a word character here
// but a path separator in `src/pricing_test.ts`, and `pricing_test` must not
// attest a keyword `test`. A hit is a whole path segment or whole word.
function wholeTerm(hay: string, term: string): boolean {
  if (!term) return false;
  let from = hay.indexOf(term);
  while (from >= 0) {
    const before = from === 0 ? " " : hay[from - 1];
    const after = from + term.length;
    const next = after >= hay.length ? " " : hay[after];
    if (!/[\w-]/.test(before) && !/[\w-]/.test(next)) return true;
    from = hay.indexOf(term, from + 1);
  }
  return false;
}

/**
 * The declared keyword that the ledger corroborates, or null. Keywords shorter
 * than three characters are skipped: they match too much of a command line to
 * establish that the session used the thing they name.
 */
export function corroboratedKeyword(
  keywords: readonly string[] | undefined,
  ledger: string,
): string | null {
  if (!keywords || !keywords.length || !ledger) return null;
  for (const raw of keywords) {
    if (typeof raw !== "string") continue;
    const term = raw.trim().toLowerCase();
    if (term.length < 3) continue;
    if (wholeTerm(ledger, term)) return term;
  }
  return null;
}

export type AttestVerdict =
  | { attested: true; via: "value" | "ledger" | "undecidable" }
  | { attested: false };

/**
 * Whether a guided candidate keeps the hint-channel tag. Non-guided candidates
 * are outside this decision and come back `undecidable`, so a caller can run
 * the whole candidate list through it and act only on `attested: false`.
 */
export function guidedAttestation(
  candidate: CaptureCandidate,
  ledger: string,
  userText = "",
): AttestVerdict {
  if (candidate.guided !== true) return { attested: true, via: "undecidable" };
  // Check the user turns too, since a substring quote can cut a larger
  // number short.
  const evidence = guidedValues(candidate, userText, candidate.original);
  if (evidence === "unsupported") return { attested: false };
  if (evidence === "supported" || statesValue(candidate.original ?? ""))
    return { attested: true, via: "value" };
  if (!candidate.kw || !candidate.kw.length)
    return { attested: true, via: "undecidable" };
  // No ledger means no window into what the session did, not a session that did
  // nothing: the tail is capped and a caller may hold no state for this id. With
  // nothing to compare against there is no evidence either way, so the grant
  // stands rather than resting on an absence.
  if (!ledger) return { attested: true, via: "undecidable" };
  if (corroboratedKeyword(candidate.kw, ledger))
    return { attested: true, via: "ledger" };
  return { attested: false };
}

/** Same normalisation the runtime quote check uses. */
export function normWs(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

// Use the same decision before consuming a quote and at write time.
// An incomplete spec can still stand as the exact user sentence alone.
export function specEvidence(
  c: CaptureCandidate,
  userText: string,
  quote?: string,
): "supported" | "verbatim" | "unsupported" {
  if (c.klass !== "spec") return "supported";
  if (!c.ref || !c.claim) {
    const literal = quote && normWs(quote);
    return literal &&
      literal === normWs(c.content) &&
      userText.split(/(?<=[.!?])\s+|\n/).some((s) => normWs(s) === literal)
      ? "verbatim"
      : "unsupported";
  }
  return userSpecified(c.ref, c.claim, userText) &&
    (!quote || quote === userText || userSpecified(c.ref, c.claim, quote))
    ? "supported"
    : "unsupported";
}

/**
 * Clears the guided standing of every candidate the ledger cannot corroborate.
 * The verbatim quote goes with it: injection renders it as "user said", which is
 * the attribution this decision just refused. The comparison fields ride guided
 * rows only, so they are cleared for the same reason. The prose stays — this
 * removes a privilege, never a fact.
 *
 * Returns the number of rows demoted so the caller can record it; a demotion
 * that leaves no trace is the failure mode the evidence line exists for.
 */
export function withholdUngroundedGuidance(
  candidates: CaptureCandidate[],
  ledger: string,
  userText: string,
  numericText = userText,
): number {
  let withheld = 0;
  for (const c of candidates) {
    const evidence =
      c.klass === "spec" && !c.guided
        ? "unsupported"
        : specEvidence(c, userText, c.original);
    if (
      evidence === "supported" &&
      guidedAttestation(c, ledger, numericText).attested
    )
      continue;
    if (evidence !== "verbatim") {
      c.guided = false;
      c.original = undefined;
    }
    c.ref = undefined;
    c.claim = undefined;
    c.klass = undefined;
    withheld++;
  }
  return withheld;
}
