import type { CaptureCandidate } from "./prompt.ts";
import { normWs } from "./guided-rules.ts";

// Scope a single instruction, never an entire turn or all open work. The
// extractor can miss the flag even while copying the qualifier verbatim.
const temporary =
  /(?<!\bnot )\b(?:(?:for )?this (?:session|task|run|rehearsal) only|only (?:for |in )?this (?:session|task|run|rehearsal))\b/i;

/**
 * Before attestation can discard original, bind a temporary instruction to
 * words the user actually typed. The flag may prevent persistence on its own,
 * but it cannot grant the model a slot in the session's prompt.
 */
export function scopeSessionFacts(
  candidates: CaptureCandidate[],
  userText: string,
): CaptureCandidate[] {
  if (!candidates.length) return candidates;
  const instructions = userText
    .split(/(?<=[.!?])\s+|\n/)
    .map(normWs)
    .filter((sentence) => temporary.test(sentence));
  return candidates.flatMap((c) => {
    const quote = c.original && normWs(c.original);
    const content = normWs(c.content);
    const source = instructions.find(
      (sentence) =>
        sentence.includes(content) ||
        (quote &&
          (quote === sentence ||
            (quote.length >= 20 && sentence.includes(quote)) ||
            quote.startsWith(`${sentence} `))),
    );
    if (
      !source &&
      !c.session &&
      !temporary.test(content) &&
      !(quote && temporary.test(quote))
    )
      return [c];
    // Do not inject an unsupported paraphrase or copy unbounded source text.
    if (!source || source.length < 20 || source.length > 600) return [];
    return [{ type: c.type, scope: c.scope, content: source, session: true }];
  });
}
