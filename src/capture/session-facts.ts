import type { CaptureCandidate } from "./prompt.ts";
import { normWs } from "./guided-rules.ts";

const period = "(?:this|the current) (?:session|task|run|rehearsal)";
const prep = "(?:for|during|in)";
const qualifier = `(?:(?:just|only) (?:${prep} )?${period}|(?:${prep} )?${period} only)`;
const label = new RegExp(`^${qualifier}[,:.!?]*$`, "i");
const marker = new RegExp(String.raw`\b${qualifier}\b`, "gi");

// A qualifier can be embedded ("please, for this session only, ...").
// Avoid direct objects ("clear only the current session") and incidental
// counts ("in this run only 3 tests passed"). Inspect bounded neighbors.
function lifetime(text: string) {
  for (const m of text.matchAll(marker)) {
    const left = text.slice(Math.max(0, m.index - 32), m.index);
    const right = text.slice(m.index + m[0].length, m.index + m[0].length + 32);
    if (/(?:\bnot|n['’]t) $/i.test(left)) continue;
    const atStart = !left || /(?:[,;:] |\b(?:but|and|except) )$/i.test(left);
    const atEnd = /^[)\]".,;:!?]*$/.test(right);
    if (
      !atStart &&
      /^(just|only) (this|the current) /i.test(m[0]) &&
      (!atEnd || / the current /i.test(m[0]))
    )
      continue;
    if (
      atEnd ||
      /^[,;:).!?]|^ (?:because|since|as|please)\b/i.test(right) ||
      (atStart && /\b(?:for|during|in)\b/i.test(m[0]) && /^ [a-z]/i.test(right))
    )
      return m;
  }
}
const temporary = (text: string) => !!lifetime(text);

// A standalone heading applies to the paragraph below it, including
// numbered lists. Keep semicolon-separated instructions together.
function sentences(turn: string) {
  const groups: string[] = [];
  // Markdown lists often have a blank line after the heading.
  const paragraphs = turn.replace(/:[ \t]*\r?\n(?:[ \t]*\r?\n)+/g, ":\n");
  for (const paragraph of paragraphs.split(/\r?\n[ \t]*\r?\n/)) {
    const lines = paragraph.split(/\r?\n/);
    for (const [i, line] of lines.entries()) {
      const text = normWs(line.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, ""));
      if (!text) continue;
      if (label.test(text) && i + 1 < lines.length) {
        groups.push(normWs([text, ...lines.slice(i + 1)].join(" ")));
        break;
      }
      const pieces = text.split(/(?<=[.!?])\s+/);
      for (let j = 0; j < pieces.length; j++) {
        const part = pieces[j];
        if (label.test(part)) {
          if (j + 1 < pieces.length) {
            groups.push(`${part} ${pieces[++j]}`);
            continue;
          }
          if (groups.length) {
            groups[groups.length - 1] += ` ${part}`;
            continue;
          }
        }
        groups.push(part);
      }
    }
  }
  return groups;
}

// Split only at a change of lifetime. In "Always run tests except on
// Windows, but skip them this session only", keep the Windows exception.
// Find the nearest join once instead of re-scanning every possible suffix.
function clauses(turn: string) {
  return sentences(turn).flatMap((sentence) => {
    const limit = lifetime(sentence);
    if (!limit) return [sentence];
    const start = limit.index;
    const end = start + limit[0].length;
    const before = sentence.slice(0, start);
    const after = sentence.slice(end);
    const adjacent = /,? (?:and|but|except) $/i.exec(before);
    // "but only for this session, thanks" qualifies the preceding
    // statement. A reason or courtesy is not a second instruction.
    const trailing =
      /^(?:,? )(?:thanks|because|since|as|please[.!?]*$|thank you)\b/i.test(
        after,
      );
    if (adjacent && !trailing && !label.test(sentence.slice(start)))
      return [sentence.slice(0, adjacent.index), sentence.slice(start)];
    if (!before || adjacent) return [sentence];
    const next = /^,? but /i.exec(after);
    if (next) return [sentence.slice(0, end), after.slice(next[0].length)];
    // Search the original string so Unicode case folding cannot shift offsets.
    let prev = -1;
    for (const join of before.matchAll(/ but /gi)) prev = join.index;
    if (prev > 0)
      return [
        before.slice(0, prev).replace(/,$/, ""),
        sentence.slice(prev + 5),
      ];
    return [sentence];
  });
}

export function splitSessionInstructions(turn: string) {
  const parts = clauses(turn);
  return parts.some(temporary) ? parts.join("\n") : turn;
}

/** Restrict session facts to words verified against a user turn. */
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
    if (
      !c.session &&
      quote &&
      standing.includes(quote) &&
      !temporary(content) &&
      quote.includes(content)
    )
      return [c];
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
