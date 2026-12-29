import { claimKey } from "../core/claim-key.ts";

// Restrict comparison to the same literal or an explicit percentage.
// Numeric-looking text such as versions 1.10 and 1.1 can be distinct.
function matchesValue(words: string, claim: string, rhs: string): boolean {
  // A quoted setting may carry the unit named by the identifier and a
  // description. Keep a list of examples with its introductory clause.
  const setting =
    /^(\d+) ([a-zA-Z]+)(?: (?:from|for|after|before|per) [^\d,.!?]+(?:, including [^\d.!?]+)?)?$/.exec(
      rhs,
    );
  if (setting && words.endsWith(" " + setting[2].toLowerCase())) {
    return claim === setting[1] || claim === setting[1] + " " + setting[2];
  }

  const [value, ...tail] = rhs.split(/,\s+/);
  // A subsequent clause might correct this one. Accept an explicit
  // contrast or a separate named setting, never an implicit correction.
  if (
    tail.some(
      (s) =>
        !/^not \S+$/i.test(s) &&
        (!/^(?:and )?the [\w ]+ is /i.test(s) ||
          /\b(?:correct|value|instead|actually|wrong)\b/i.test(s) ||
          s.replaceAll("_", " ").toLowerCase().includes(words)),
    )
  )
    return false;
  if (value === claim) return true;
  const raw = value.replace(/ percent$/i, "%");
  return (
    (raw.endsWith("%") || claim.endsWith("%")) &&
    claimKey(raw, false) === claimKey(claim, false)
  );
}

// Only direct declarations in user turns can support a specification.
// Keep the latest explicit declaration so an older turn cannot veto a
// correction. An ambiguous follow-up cannot authorize a code change.
export function userSpecified(
  ref: string,
  claim: string,
  userText: string,
): boolean {
  const words = ref
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .replaceAll("_", " ");
  let found = false;
  let fence = "";
  for (const line of userText.split("\n")) {
    if (fence) {
      const close = line.trim();
      if (
        close.length >= fence.length &&
        [...close].every((c) => c === fence[0])
      )
        fence = "";
      continue;
    }
    fence = /^\s*(`{3,}|~{3,})/.exec(line)?.[1] ?? "";
    if (fence || /^\s*>/.test(line)) continue;
    for (const part of line.split(/(?<=[.!?;])\s+/)) {
      if (part.length > 512) continue;
      const statement = part
        .trim()
        .replaceAll("`", "")
        .replace(/[.!;]$/, "");
      if (!statement || statement.includes("?")) continue;
      const declaration = statement
        .replace(/^[-*] +/, "")
        .replace(/^(?:no|actually|instead),\s+/i, "")
        .replace(/^(?:please )?(?:set|make|change|update) /i, "")
        .replace(/^the (?:constant )?/i, "");
      if (
        /^(?:it|this|that) (?:is|should|must|needs|has|to|\d)/i.test(
          declaration,
        )
      )
        found = false;
      const match =
        /^([\w ]+?)(?: in [\w./-]+)?(?: (?:must be|should be|has to be|needs to be|is|to|from \S+ to) | *[:=] *)(.+)$/i.exec(
          declaration,
        );
      if (!match) continue;
      const [, subject, rhs] = match;
      if (subject === ref || subject.toLowerCase() === words)
        found = matchesValue(words, claim, rhs);
    }
  }
  return found;
}
