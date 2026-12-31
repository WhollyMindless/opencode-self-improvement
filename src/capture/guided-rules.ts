// The deterministic guided-candidate pass runs only when captureGuidedRules
// is enabled. The default is off.
//
// A model can omit a user-stated rule or fail to flag it as guided. The
// field's convergent fix is "LLM proposes, rules dispose" (arXiv 2604.27906
// schema-grounded memory; neuro-symbolic extraction, Nat. Comm. Med. 2025;
// MEDIQA-SYNUR 2026 exact-evidence grounding): decide WHAT must be guided
// deterministically from the user's own lines, let the model only PHRASE it,
// and validate the quote on the write path so a miss becomes a retriable
// event, not a silent omission.
//
// Contract:
// - findGuidedQuotes scans user text (the REQUESTS prose plus transcript
//   user: lines) sentence by sentence; a sentence stating a value or a rule
//   yields its VERBATIM text (whitespace-normalised, capped).
// - mergeGuidedCandidates lets the model phrase a pre-pass quote (matched by
//   its own verbatim original or by numeric overlap) but never clear the
//   guided flag or drop the quote: an unmatched quote gets a deterministic
//   fallback row.
// - All functions are TOTAL like the rest of capture: junk input yields
//   []/passthrough, never a throw.
import { guidedValues, normWs, specEvidence } from "./attest.ts";
import type { CaptureCandidate } from "./prompt.ts";

export { normWs };

/** Cap mirrors the store's original field; a quote is a substring, so a
 * truncation at a space boundary stays verbatim. */
export const GUIDED_QUOTE_CHARS = 300;

// Decidable stated-fact shapes (the class the bench's guidance lives in):
// a number/rate/currency, or an explicit rule assertion. Deliberately
// narrow — the guided lane is capped and budgeted, but a rule that flags
// ordinary prose would still be noise by construction.
const VALUE_RE = /\d+(?:[.,]\d+)?\s*%|\d+\.\d+|[$€£]\s*\d/;
const RULE_RE =
  /\b(must be|must equal|must include|has to be|is set to|is exactly|the correct\b|is inclusive|not only\b|always|never|the rule is)\b/i;

/**
 * Verbatim sentences from the user's own text that state a value or a rule.
 * `userText` is the REQUESTS prose plus the transcript's user: lines — never
 * assistant output, so a stored quote can only be what the user said.
 */
export function findGuidedQuotes(userText: string): string[] {
  const out: string[] = [];
  for (const raw of userText.split(/(?<=[.!?])\s+|\n/)) {
    const s = normWs(raw.replace(/^\s*user:\s*/i, ""));
    if (s.length < 12 || s.length > 2000) continue;
    if (!VALUE_RE.test(s) && !RULE_RE.test(s)) continue;
    // Imperatives scoping THIS job are instructions, not stated facts
    // ("do not create tests"); the capture contract expires them with the task.
    if (/^(do|don't|dont|never create|only touch)\b/i.test(s)) continue;
    const quote =
      s.length > GUIDED_QUOTE_CHARS
        ? normWs(s.slice(0, GUIDED_QUOTE_CHARS).replace(/\s\S*$/, ""))
        : s;
    if (quote.length >= 12 && !out.includes(quote)) out.push(quote);
    // Bound the lane the way injection bounds it (GUIDED_INJECT_CAP): a user
    // message that states five facts is a fixture, not a session.
    if (out.length === 3) break;
  }
  return out;
}

const NUMBERS_RE = /\d+(?:[.,]\d+)?/g;

function numbers(s: string): Set<string> {
  return new Set(s.match(NUMBERS_RE) ?? []);
}

// The connective prose a guidance sentence is full of. Kept small on purpose:
// the point is only to stop a sentence's grammar from counting as topical
// overlap with everything else in the store.
const WORD_STOP = new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "have",
  "has",
  "was",
  "were",
  "are",
  "not",
  "only",
  "must",
  "should",
  "would",
  "could",
  "will",
  "shall",
  "then",
  "than",
  "per",
  "via",
  "its",
]);

/** Content words (length >= 3, letter-initial, so "5.0" never qualifies). */
function topicWords(s: string): Set<string> {
  return new Set(
    (s.toLowerCase().match(/[a-z][a-z0-9_-]{2,}/g) ?? []).filter(
      (w) => !WORD_STOP.has(w),
    ),
  );
}

function sharesTopic(a: Set<string>, b: Set<string>): boolean {
  for (const w of a) if (b.has(w)) return true;
  return false;
}

/**
 * One row per pre-pass quote. A model candidate that already carries the
 * verbatim quote keeps its phrasing; one that states the same numbers keeps
 * its phrasing and gains the quote + the guided flag EVEN IF the model left
 * the flag off — clearing guidance by omission is exactly the measured miss
 * mode. An unmatched quote becomes a deterministic fallback row, so the
 * emission the model skipped still lands.
 */
export function mergeGuidedCandidates(
  quotes: string[],
  candidates: CaptureCandidate[],
): CaptureCandidate[] {
  const out = [...candidates];
  for (const quote of quotes) {
    const nums = numbers(quote);
    const topics = topicWords(quote);
    // Two boundaries this shape needs:
    // - ONE quote per candidate. Re-matching a candidate that already carries a
    //   quote overwrote the first fact, so three user sentences all stating
    //   10.0 stored a single row.
    // - a shared number plus a shared CONTENT word. A number alone matches a
    //   version label as happily as a measurement, which marked an unrelated
    //   "Release 5.0" row with a refill-threshold quote.
    // The cost is deliberate: a model phrasing that shares no word with the
    // user's sentence now yields an extra fallback row instead of a merge. The
    // fact survives either way; a merge that quotes the wrong fact does not.
    const match = out.find((c) => {
      // An unsupported rewrite would lose its grant at attestation.
      // Leave the quote available for the verbatim fallback instead.
      // A verbatim incomplete spec loses its comparison fields, so a
      // stray claim cannot require a second copy of the same sentence.
      // Check this sentence alone here. A later correction vetoes the
      // earlier spec at write time and must not revive it as a fallback.
      const spec = specEvidence(c, quote, quote);
      if (
        spec === "unsupported" ||
        (spec !== "verbatim" && guidedValues(c, quote) === "unsupported")
      )
        return false;
      if (c.original !== undefined) return normWs(c.original) === quote;
      if (normWs(c.content) === quote) return true;
      return (
        nums.size > 0 &&
        [...numbers(c.content)].some((n) => nums.has(n)) &&
        sharesTopic(topicWords(c.content), topics)
      );
    });
    if (match) {
      match.guided = true;
      match.original = quote;
      continue;
    }
    const content = `User-stated guidance: "${quote}"`.slice(0, 600);
    out.push({
      type: "context",
      scope: "user-guidance",
      content,
      guided: true,
      original: quote,
    });
  }
  return out;
}

/**
 * The write-path validator (design §4.3): a guided candidate carrying a
 * quote the user never wrote is refused, not silently stripped — the
 * deterministic pre-pass re-offers the fact with the true quote on the same
 * pass, which makes the miss a retriable event. A guided candidate with NO
 * quote is the model's own judgment and passes (unchanged behavior).
 * Returns the survivors plus the refused quotes for evidence.
 */
export function validateGuidedQuotes(
  candidates: CaptureCandidate[],
  userText: string,
): { kept: CaptureCandidate[]; refused: string[] } {
  const hay = normWs(userText);
  const kept: CaptureCandidate[] = [];
  const refused: string[] = [];
  for (const c of candidates) {
    if (c.guided === true && c.original !== undefined) {
      const q = normWs(c.original);
      if (!hay.includes(q)) {
        refused.push(q);
        continue;
      }
      c.original = q;
    }
    kept.push(c);
  }
  return { kept, refused };
}
