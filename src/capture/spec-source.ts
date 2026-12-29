import { claimKey } from "../core/claim-key.ts";

// Recognize a narrow set of direct assertions. A model cannot supply the
// evidence for its own claim. Ambiguity costs priority, never the prose.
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
    const marker = /^\s*(```|~~~)/.exec(line)?.[1];
    if (marker) {
      fence = fence === marker ? "" : fence || marker;
      continue;
    }
    if (fence || /^\s*>/.test(line)) continue;
    for (const part of line.split(/(?<=[.!?;])\s+/)) {
      if (part.length > 512) continue;
      const statement = part
        .trim()
        .replace(/[`]/g, "")
        .replace(/[.!;]$/, "");
      if (!statement || statement.includes("?")) continue;
      const declaration = statement
        .replace(/^(?:no|actually|instead),\s+/i, "")
        .replace(/^(?:please )?(?:set|change|update) /i, "")
        .replace(/^the (?:constant )?/i, "");
      const match =
        /^([\w ]+?)(?: in [\w./-]+)?(?: (?:must be|should be|has to be|needs to be|is|to|from \S+ to) | *[:=] *)(.+)$/i.exec(
          declaration,
        );
      if (!match) continue;
      const [, subject, rhs] = match;
      if (subject !== ref && subject.toLowerCase() !== words) continue;
      // An explicit setting can carry the unit named by the identifier
      // and context, as in "HOLD_MINUTES is 37 minutes from arrival".
      const setting =
        /^(\d+) ([a-zA-Z]+)(?: (?:from|for|after|before|per) [^\d.!?]+)?$/.exec(
          rhs,
        );
      if (
        setting &&
        words.endsWith(" " + setting[2].toLowerCase()) &&
        (claim === setting[1] || claim === setting[1] + " " + setting[2])
      ) {
        found = true;
        continue;
      }
      const [value, ...tail] = rhs.split(/,\s+/);
      // A second instruction can contradict the first even if the model
      // copied only the first clause. Allow a separate named declaration.
      if (
        tail.some(
          (s) =>
            !/^not \S+$/i.test(s) &&
            (!/^(?:and )?the [\w ]+ is /i.test(s) ||
              s.includes(ref) ||
              s.toLowerCase().includes(words)),
        )
      )
        return false;
      if (value === claim) {
        found = true;
        continue;
      }

      // Only normalize explicit percentages. Text such as release numbers
      // 1.10 and 1.1 can refer to different things.
      const raw = value.replace(/ percent$/i, "%");
      if (
        !(raw.endsWith("%") || claim.endsWith("%")) ||
        claimKey(raw, false) !== claimKey(claim, false)
      )
        return false;
      found = true;
    }
  }
  return found;
}
