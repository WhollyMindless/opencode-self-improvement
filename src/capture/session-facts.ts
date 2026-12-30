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
    // Explicit prepositional limits do not depend on whatever explanation
    // follows them. "In this run only 3 passed" is a quantity, though.
    if (/\b(?:for|during|in)\b/i.test(m[0])) {
      if (/ task$/i.test(m[0]) && /^ runner\b/i.test(right)) continue;
      if (
        / only$/i.test(m[0]) &&
        (/^ \d/.test(right) ||
          (left && /^ (?:runs?|works?) (?:on|in)\b/i.test(right)))
      )
        continue;
      return m;
    }
    // A bare "only this session" needs a boundary to distinguish an
    // instruction from a direct object or a description of session state.
    if (!left || /(?:[,;:] |\bbut )$/i.test(left)) {
      if (!right || /^[,:.!?]/.test(right)) return m;
    } else if (!/the current/i.test(m[0]) && /^[)\]".,;:!?]*$/.test(right))
      return m;
  }
}
const temporary = (text: string) => !!lifetime(text);

// Blank lines between Markdown list items do not end a heading's scope.
// A new paragraph of ordinary prose does.
const bullet = /^(?:[-*+]|\d+[.)])\s+/;
function sentences(turn: string) {
  const groups: string[] = [];
  const lines = turn.split(/\r?\n/).map(normWs);
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i].replace(bullet, "");
    if (!text) continue;
    if (
      (label.test(text) || (text.endsWith(":") && temporary(text))) &&
      i + 1 < lines.length
    ) {
      const block = [text];
      let gap = false;
      while (i + 1 < lines.length) {
        const next = lines[i + 1];
        if (!next) {
          gap = true;
          i++;
          continue;
        }
        if (gap && block.length > 1 && !bullet.test(next)) break;
        block.push(next);
        i++;
        gap = false;
      }
      if (block.length > 1) {
        groups.push(block.join(" "));
        continue;
      }
    }
    const pieces = text.split(/(?<=[.!?])\s+/);
    for (let j = 0; j < pieces.length; j++) {
      const part = pieces[j];
      if (label.test(part)) {
        if (j > 0 || (groups.length && j + 1 === pieces.length)) {
          groups[groups.length - 1] += ` ${part}`;
          continue;
        }
        if (j + 1 < pieces.length) {
          groups.push(`${part} ${pieces[++j]}`);
          continue;
        }
      }
      groups.push(part);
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
    const adjacent = /(?:,? (?:and|but|except)|;) $/i.exec(before);
    // A trailing "but only for this session" qualifies what came before,
    // irrespective of a reason or courtesy that follows. Separate only
    // when an independent lasting policy precedes a new instruction.
    if (adjacent) {
      if (/^(?:just|only) /i.test(limit[0])) return [sentence];
      const left = sentence.slice(0, adjacent.index);
      if (
        !label.test(sentence.slice(start)) &&
        /\b(?:always|never|normal|normally|default|standing|usually|permanent)\b/i.test(
          left,
        )
      )
        return [left, sentence.slice(start)];
      return [sentence];
    }
    if (!before || after.startsWith(":")) return [sentence];
    const next = /^,? but /i.exec(after);
    if (next) return [sentence.slice(0, end), after.slice(next[0].length)];
    // Search the original string so Unicode case folding cannot shift offsets.
    let prev = -1;
    for (const join of before.matchAll(/ but /gi)) prev = join.index;
    if (
      prev > 0 &&
      !/^(?:that|it|this)(?: is|[’\x27]s)? $/i.test(before.slice(prev + 5))
    )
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
  const turns = userTurns.map(clauses);
  const parts = turns.flat();
  const instructions = parts.filter(temporary);
  if (!instructions.length) return candidates.filter((c) => !c.session);
  const standing = parts.filter((p) => !temporary(p));
  const uninterrupted = turns
    .filter((turn) => !turn.some(temporary))
    .map((turn) => turn.join(" "));
  const mixedTurns = userTurns.map(normWs);
  const lasting = [...standing, ...uninterrupted];
  const supported = (text: string) => lasting.some((p) => p.includes(text));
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
      const literal = supported(content);
      const safeQuote = !quote || supported(quote);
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
        (literal || !mixedTurns.some((t) => t.includes(content))) &&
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
