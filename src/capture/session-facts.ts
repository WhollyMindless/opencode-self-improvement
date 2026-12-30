import type { CaptureCandidate } from "./prompt.ts";
import { normWs } from "./guided-rules.ts";

// Only a prefix of a structured user message is a directive. Match before
// redaction, whitespace folding, prompt truncation or English heuristics.
export const sessionMarker = /^\s*\[session-only\](?=\s|$)/i;

export function sessionFact(text: string): CaptureCandidate[] {
  const content = normWs(text);
  if (content.length < 20 || content.length > 600) return [];
  return [
    {
      type: "context",
      scope: "session",
      content,
      status: "open",
      session: true,
    },
  ];
}

const period = "(?:this|the current) (?:session|task|run|rehearsal)";
const prep = "(?:for|during|in)";
const qualifier = `(?:(?:just|only) (?:${prep} )?${period}|(?:${prep} )?${period} only)`;
// A detached limit can still include courtesy or an explanation.
const label = new RegExp(
  `^(?:but )?(?:please,? )?${qualifier}(?:(?:,? (?:please|thanks))?[,:.!?]*|,? (?:because|so|while|to) [^,]+)$`,
  "i",
);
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
      if (!right || /^[,:.!?]/.test(right) || /\bbut $/i.test(left)) return m;
    } else if (!/the current/i.test(m[0]) && /^[)\]".,;:!?]*$/.test(right))
      return m;
  }
}
const temporary = (text: string) => !!lifetime(text);

const bullet = /^(?:[-*+]|\d+[.)])\s+/;
const policy =
  /\b(?:always|never|normal|normally|default|standing|usually|permanent)\b/i;
const heading = /^(#{1,6})\s+/;
const plain = (s: string) =>
  s.replace(heading, "").replace(bullet, "").replace(/[*_~]/g, "").trim();
const isLabel = (s: string) =>
  label.test(plain(s).replace(/^\((.+)\)[.!?]*$/, "$1"));
type Span = { text: string; limited: boolean };

// Separate an explicit change of policy, never a courtesy or reason
// attached to a trailing limit. Keep ambiguous mixed sentences together.
function clauses(sentence: string): Span[] {
  const limit = lifetime(sentence);
  const lasting = (text: string) => ({ text, limited: false });
  const local = (text: string) => ({ text, limited: true });
  if (!limit) return [lasting(sentence)];
  const start = limit.index;
  const end = start + limit[0].length;
  const before = sentence.slice(0, start);
  const after = sentence.slice(end);
  const adjacent = /(?:,? (?:and|but|except)|;) $/i.exec(before);
  if (adjacent) {
    const left = sentence.slice(0, adjacent.index);
    if (
      !/^(?:just|only) /i.test(limit[0]) &&
      !isLabel(sentence.slice(start)) &&
      policy.test(left)
    )
      return [lasting(left), local(sentence.slice(start))];
    return [local(sentence)];
  }
  if (!before || after.startsWith(":")) return [local(sentence)];
  const next = /^,? but /i.exec(after);
  if (next && policy.test(after) && !temporary(after))
    return [
      local(sentence.slice(0, end)),
      lasting(after.slice(next[0].length)),
    ];
  let prev = -1;
  for (const join of before.matchAll(/ but /gi)) prev = join.index;
  if (
    prev > 0 &&
    policy.test(before.slice(0, prev)) &&
    !/^(?:(?:please|that|it|this)(?: is|[’\x27]s)? )?$/i.test(
      before.slice(prev + 5),
    )
  )
    return [
      lasting(before.slice(0, prev).replace(/,$/, "")),
      local(sentence.slice(prev + 5)),
    ];
  return [local(sentence)];
}

// Resolve scope while indentation, paragraph breaks and heading levels
// still exist. A limit must survive even if a later quote omits the label.
function partition(turn: string) {
  const lines = turn.split(/\r?\n/);
  const spans: Span[] = [];
  let section = 0;
  for (let i = 0; i < lines.length; i++) {
    let text = normWs(lines[i]);
    if (!text) continue;
    const depth = heading.exec(text)?.[1].length;
    if (depth) {
      if (section && depth <= section) section = 0;
      if (!section && temporary(plain(text))) section = depth;
    }
    if (section || depth) {
      spans.push({ text, limited: !!section });
      continue;
    }
    const title = plain(text);
    if (
      (isLabel(text) && !/[.!?)]$/.test(title)) ||
      (title.endsWith(":") && temporary(title))
    ) {
      const block = [text];
      let gap = false,
        list = false;
      while (i + 1 < lines.length) {
        const raw = lines[i + 1];
        const next = normWs(raw);
        if (!next) {
          gap = true;
          i++;
          continue;
        }
        if (heading.test(next)) break;
        const item = bullet.test(next);
        if (block.length > 1 && (list ? !item && !/^\s/.test(raw) : gap)) break;
        list ||= item;
        block.push(next);
        gap = false;
        i++;
      }
      spans.push({ text: block.join(" "), limited: true });
      continue;
    }
    // Preserve soft wraps, including a standalone trailing qualifier.
    while (i + 1 < lines.length) {
      const next = normWs(lines[i + 1]);
      if (!next || bullet.test(next) || heading.test(next)) break;
      // A punctuated or indented limit ends this instruction. Never
      // look across a paragraph break for a list it might introduce.
      if (
        isLabel(next) &&
        (/[:,]$/.test(plain(next)) ||
          (!/^\s/.test(lines[i + 1]) &&
            !/[.!?)]$/.test(plain(next)) &&
            !/[.!?)]$/.test(text) &&
            bullet.test(normWs(lines[i + 2] ?? ""))))
      )
        break;
      if (plain(next).endsWith(":") && temporary(plain(next))) break;
      text += " " + next;
      i++;
    }
    const parts = text.split(
      /(?<=[.!?]\)?[*_~]{0,3})\s+|(?<=\)[*_~]{0,3})\s+(?=(?:always|never)\b)/i,
    );
    let ambiguous = false;
    for (let j = 0; j < parts.length; j++) {
      const part = parts[j];
      if (isLabel(part)) {
        if (j > 0) {
          const previous = spans[spans.length - 1];
          previous.text += " " + part;
          previous.limited = true;
          ambiguous = true;
        } else {
          spans.push({
            text: parts[1] ? part + " " + parts[++j] : part,
            limited: true,
          });
        }
      } else if (ambiguous && !policy.test(part.split(" ", 1)[0])) {
        spans.push({ text: part, limited: true });
        ambiguous = false;
      } else {
        spans.push(...clauses(part));
        ambiguous = false;
      }
    }
  }
  return spans;
}

// A rejected quote cannot grant authority. Keep its negative signal so
// stripping an unverified source never turns a one-off into a lasting rule.
export function limitedQuote(quote: unknown) {
  return (
    typeof quote === "string" &&
    (temporary(normWs(quote)) ||
      quote
        .split(/\r?\n/)
        .some((line) => isLabel(normWs(line)) || sessionMarker.test(line)))
  );
}

export function discardUnverifiedQuote(c: CaptureCandidate) {
  if (limitedQuote(c.original)) c.session = true;
  c.original = undefined;
}

export function sessionInstructions(userTurns: string[]) {
  const turns = userTurns.map(partition);
  const instructions: string[] = [];

  const runs: string[] = [];
  for (const parts of turns) {
    const run: string[] = [];
    for (const part of parts) {
      if (part.limited) {
        instructions.push(part.text);
        if (run.length) runs.push(run.join(" "));
        run.length = 0;
      } else {
        run.push(part.text);
      }
    }
    if (run.length) runs.push(run.join(" "));
  }
  const guidedText = turns
    .map((parts, i) =>
      parts.some((p) => p.limited)
        ? parts.map((p) => p.text).join("\n")
        : userTurns[i],
    )
    .join("\n");
  // Formatting differences can veto a durable write but never attest
  // a quote. Return the original redacted source, not a folded string.
  const key = (s: string) => s.toLowerCase().replace(/[.!?]$/, "");
  const folded = instructions.map(key);
  const mixedTurns = userTurns.map(normWs);
  const foldedTurns = instructions.length ? mixedTurns.map(key) : [];
  const foldedRuns = instructions.length ? runs.map(key) : [];
  const supported = (text: string) => runs.some((p) => p.includes(text));
  function scope(candidates: CaptureCandidate[]): CaptureCandidate[] {
    return candidates.flatMap((c) => {
      const content = normWs(c.content);
      const quote = c.original && normWs(c.original);
      // Independent observations can describe product behavior limited to
      // a session. They still undergo the usual evidence and write checks.
      const independent =
        !c.session &&
        !c.guided &&
        !quote &&
        (c.type === "learning" || c.type === "blocker");
      if (!instructions.length) {
        if (independent) return [c];
        return c.session || temporary(content) || (quote && temporary(quote))
          ? []
          : [c];
      }
      // A user quote is more specific than a substring of a different
      // sentence (e.g. "do NOT skip the tests" followed by an exception).
      if (
        !c.session &&
        quote &&
        supported(quote) &&
        !instructions.some((p) => p.includes(quote)) &&
        !temporary(content) &&
        key(quote).includes(key(content))
      )
        return [c];
      const quoted =
        quote &&
        instructions.find(
          (p) => p === quote || (quote.length >= 12 && p.includes(quote)),
        );
      const match = key(content);
      const source =
        quoted ||
        (match && instructions[folded.findIndex((p) => p.includes(match))]);

      if (!source && !c.session) {
        const literal = supported(content);
        const safeQuote = !quote || supported(quote);
        // Narrow even a clipped mixed quote. It may end just before the
        // lifetime qualifier and still expose the exception at injection.
        if (
          quote &&
          !safeQuote &&
          literal &&
          !temporary(content) &&
          mixedTurns.some((t) => t.includes(quote))
        ) {
          return [
            { ...c, original: quote.includes(content) ? content : undefined },
          ];
        }
        // In a window with an explicit limit, withhold a paraphrase that
        // still names its lifetime but cannot be tied to the exact words.
        if (
          safeQuote &&
          (independent || !temporary(content)) &&
          (literal ||
            foldedRuns.some((t) => t.includes(match)) ||
            !foldedTurns.some((t) => t.includes(match))) &&
          !instructions.some((p) => content.includes(p))
        )
          return [c];
      }
      const fact =
        source ||
        (quote && instructions.find((p) => quote.startsWith(`${p} `)));
      return fact ? sessionFact(fact) : [];
    });
  }

  return { guidedText, scope };
}
