import type { CaptureCandidate } from "./prompt.ts";
import { normWs } from "./guided-rules.ts";

// Allow an unpunctuated instruction after an introductory qualifier, but
// distinguish "this session only failed because ..." from a lifetime.
const prefix =
  /^(?:for|in|during) (?:this|the current) (?:session|task|run|rehearsal) only\b/i;
const lifetime =
  /\b(?:(?:just|only) (?:(?:for|in|during) )?(?:this|the current) (?:session|task|run|rehearsal)(?! runner\b)\b|(?:this|the current) (?:session|task|run|rehearsal) only(?=$|[,.:;!?]))/i;
function temporary(text: string) {
  const match = lifetime.exec(text);
  return (
    prefix.test(text) ||
    (match !== null &&
      !/(?:\bnot|n['’]t) (?:(?:for|in|during) )?$/i.test(
        text.slice(0, match.index),
      ))
  );
}

function clauses(turn: string) {
  return (
    turn
      // A colon can introduce an instruction on the following line.
      .replace(/:\s*\n\s*/g, ": ")
      .split(/\r?\n/)
      .flatMap((line) =>
        normWs(line.replace(/^\s*[-*+]\s+/, "")).split(
          /(?<=[.!?;])\s+|,?\s+(?:but|except)\s+(?!only (?:for |in )?this\b)|,?\s+and\s+(?=(?:for|in|during) (?:this|the current) (?:session|task|run|rehearsal) only\b)/i,
        ),
      )
      .filter(Boolean)
  );
}

// Split mixed lifetimes before the guided fallback wraps a whole sentence
// into one durable quote. Leave unrelated turns exactly as they were.
export function splitSessionInstructions(turn: string) {
  const parts = clauses(turn);
  return parts.some(temporary) ? parts.join("\n") : turn;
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
  const instructions = parts.filter(temporary);
  return candidates.flatMap((c) => {
    const quote = c.original && normWs(c.original);
    const content = normWs(c.content);
    // A broad quote can span both policies. Prefer the candidate's own
    // literal clause, including when just the neighboring clause is temporary.
    const literal = parts.find((part) => part.includes(content));
    const mixedQuote =
      quote && instructions.some((part) => quote.includes(part));
    if (literal && !temporary(literal) && !c.session) {
      // Injection renders original alongside content. A mixed quote must
      // never smuggle the exception into a later session.
      if (quote && (temporary(quote) || mixedQuote))
        return [
          { ...c, original: quote.includes(content) ? content : undefined },
        ];
      return [c];
    }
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
      !mixedQuote &&
      !temporary(content) &&
      !instructions.some((part) => content.includes(part)) &&
      !(quote && temporary(quote))
    )
      return [c];
    if (!source || source.length < 20 || source.length > 600) return [];
    // Use only the actual instruction. A temporary exception is context,
    // never a replacement preference or a claim about the tree.
    return [
      {
        type: "context",
        scope: "session",
        content: source,
        status: "open",
        session: true,
      },
    ];
  });
}
