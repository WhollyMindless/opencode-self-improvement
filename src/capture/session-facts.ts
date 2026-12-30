import type { CaptureCandidate } from "./prompt.ts";
import { normWs } from "./guided-rules.ts";

// Only an explicit lifetime at an instruction boundary counts. In particular,
// "this session only failed" and "clear only the current session" describe
// behavior. They don't ask us to forget anything.
const period = "(?:this|the current) (?:session|task|run|rehearsal)";
const preposition = "(?:for|during|in)";
const qualifier = `(?:(?:just|only) (?:${preposition} )?${period}|(?:${preposition} )?${period} only)`;
const label = new RegExp(`^${qualifier}[,:.!?]*$`, "i");
const intro = new RegExp(`^${qualifier}[,:.!?]`, "i");
const prefix = new RegExp(
  `^(?:${preposition} ${period} only|(?:just|only) ${preposition} ${period}) [a-z]`,
  "i",
);
const suffix = new RegExp(String.raw`\b${qualifier}[)\]".,;:!?]*$`, "i");

function temporary(text: string) {
  if (intro.test(text) || prefix.test(text)) return true;
  const end = suffix.exec(text);
  if (!end) return false;
  const before = text.slice(0, end.index);
  if (/(?:\bnot|n['’]t) (?:for |during |in )?$/i.test(before)) return false;
  return (
    !/^(?:just|only) the current\b/i.test(end[0]) ||
    /(?:^|[,;] |but )$/i.test(before)
  );
}

// A list under a lifetime heading is a single instruction. Keep a trailing
// qualifier ("Skip X. Just for this session.") with its instruction too.
function sentences(turn: string) {
  const groups: string[] = [];
  for (const line of turn.split(/\r?\n/)) {
    const bullet = /^\s*[-*+] /.test(line);
    const text = normWs(line.replace(/^\s*[-*+]\s+/, ""));
    if (!text) continue;
    const prev = groups.at(-1);
    if (bullet && prev && intro.test(prev) && prev.includes(":")) {
      groups[groups.length - 1] += ` ${normWs(line)}`;
      continue;
    }
    for (const sentence of text.split(/(?<=[.!?;])\s+/)) {
      const last = groups.at(-1);
      if (
        last &&
        (label.test(last) || (label.test(sentence) && !sentence.endsWith(":")))
      ) {
        groups[groups.length - 1] += ` ${sentence}`;
      } else groups.push(sentence);
    }
  }
  return groups;
}

// A contrast alone does not create a second lifetime. Splitting "except
// on Windows" off a policy would silently change what the user said.
function clauses(turn: string) {
  return sentences(turn).flatMap((sentence) => {
    if (!/\b(?:only|just)\b/i.test(sentence)) return [sentence];
    for (const split of sentence.matchAll(/,?\s+(but|except|and)\s+/gi)) {
      const left = sentence.slice(0, split.index);
      const right = sentence.slice(split.index + split[0].length);
      if (label.test(right)) continue;
      if (intro.test(right) || prefix.test(right)) return [left, right];
      if (
        split[1].toLowerCase() === "and" ||
        intro.test(left) ||
        prefix.test(left)
      )
        continue;
      if (temporary(right) || temporary(left)) return [left, right];
    }
    return [sentence];
  });
}

export function splitSessionInstructions(turn: string) {
  const parts = clauses(turn);
  return parts.some(temporary) ? parts.join("\n") : turn;
}

/** Bind a one-off only to redacted user words, never to model prose. */
export function scopeSessionFacts(
  candidates: CaptureCandidate[],
  userTurns: string[],
): CaptureCandidate[] {
  if (!candidates.length) return candidates;
  const parts = userTurns.flatMap(clauses);
  const instructions = parts.filter(temporary);
  if (!instructions.length) return candidates.filter((c) => !c.session);
  const standing = parts.filter((p) => !temporary(p));
  return candidates.flatMap((c) => {
    const content = normWs(c.content);
    const quote = c.original && normWs(c.original);
    // A user quote is more specific than a substring of a different
    // sentence (e.g. "do NOT skip the tests" followed by an exception).
    const quoted =
      quote &&
      instructions.find(
        (p) => p === quote || (quote.length >= 20 && p.includes(quote)),
      );
    const source = quoted || instructions.find((p) => p.includes(content));

    if (!source && !c.session) {
      const literal = standing.some((p) => p.includes(content));
      const safeQuote = !quote || standing.some((p) => p.includes(quote));
      // Narrow even a clipped mixed quote. It may end just before the
      // lifetime qualifier and still expose the exception at injection.
      if (quote && !safeQuote && literal) {
        return [
          { ...c, original: quote.includes(content) ? content : undefined },
        ];
      }
      // In a window with an explicit limit, withhold a paraphrase that
      // still names its lifetime but cannot be tied to the exact words.
      if (
        safeQuote &&
        !temporary(content) &&
        !instructions.some((p) => content.includes(p))
      )
        return [c];
    }
    const fact =
      source || (quote && instructions.find((p) => quote.startsWith(`${p} `)));
    if (!fact || fact.length < 20 || fact.length > 600) return [];
    return [
      {
        type: "context",
        scope: "session",
        content: fact,
        status: "open",
        session: true,
      },
    ];
  });
}
