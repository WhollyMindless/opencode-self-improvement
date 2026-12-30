import type { CaptureCandidate } from "./prompt.ts";
import { normWs } from "./guided-rules.ts";

// Recognize an explicit lifetime, not "this session only failed because …".
// Avoid classifying the whole turn when it contains a standing rule too.
const temporary =
  /^(?:for this (?:session|task|run|rehearsal) only\b|this session only[:,])|(?<!\bnot |n['’]t )\b(?:(?:just|only) (?:for |in )?this (?:session|task|run|rehearsal)\b|for this (?:session|task|run|rehearsal) only(?=$|[,.:;!?]))/i;

function clauses(turn: string) {
  return normWs(turn).split(
    /(?<=[.!?;])\s+|,?\s+(?:but|except)\s+(?!only (?:for |in )?this\b)/i,
  );
}

/**
 * Before attestation can discard original, bind a temporary instruction to
 * words the user actually typed. The flag may prevent persistence on its own,
 * but it cannot grant the model a slot in the session's prompt.
 */
export function scopeSessionFacts(
  candidates: CaptureCandidate[],
  userTurns: string[],
): CaptureCandidate[] {
  if (!candidates.length) return candidates;
  const parts = userTurns.flatMap(clauses);
  const instructions = parts.filter((sentence) => temporary.test(sentence));
  return candidates.flatMap((c) => {
    const quote = c.original && normWs(c.original);
    const content = normWs(c.content);
    // A broad quote can span both policies. Prefer the candidate's own
    // literal clause, including when just the neighboring clause is temporary.
    const literal = parts.find((part) => part.includes(content));
    if (literal && !temporary.test(literal) && !c.session) return [c];
    const source = instructions.find(
      (part) =>
        part.includes(content) ||
        (quote &&
          (quote === part ||
            (quote.length >= 20 && part.includes(quote)) ||
            quote.startsWith(`${part} `))),
    );
    if (
      !source &&
      !c.session &&
      !temporary.test(content) &&
      !(quote && temporary.test(quote))
    )
      return [c];
    if (!source || source.length < 20 || source.length > 600) return [];
    // Use only the actual instruction. A temporary exception is context,
    // never a replacement preference or a claim about the tree.
    return [
      { type: "context", scope: c.scope, content: source, session: true },
    ];
  });
}
