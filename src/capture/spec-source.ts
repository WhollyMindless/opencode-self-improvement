import { claimKey } from "../core/claim-key.ts";

// Match a direct declaration, not a substring of "do not set ..." or
// a number elsewhere in a task description. Ambiguity costs priority,
// never the candidate's prose. No generated content is evidence here.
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
  for (const line of userText.split(/(?:[.!;]\s+|\n)/)) {
    if (line.length > 512) continue;
    const clause = line.trim().replaceAll("`", "").replace(/[.!]$/, "");
    if (!clause || clause.includes("?")) continue;
    const [parts, ...tail] = clause.split(/,\s+/);
    if (
      tail.some((part) =>
        /\b(?:not|instead|except|unless|but|actually|rather)\b/i.test(part),
      )
    )
      return false;
    const declaration = parts.replace(
      /^(?:please )?(?:set|change|update) |^the (?:constant )?/i,
      "",
    );
    const match =
      /^([\w ]+?)(?: in [\w./-]+)?(?: (?:must be|should be|is|to) | *[:=] *)(\S+)( percent)?$/i.exec(
        declaration,
      );
    if (!match) continue;
    const [, subject, raw, percent] = match;
    const name = subject.toLowerCase();
    // A compound natural name can have a domain qualifier, e.g. "the
    // sales tax rate" for TAX_RATE. Single identifiers must stand alone.
    const qualified =
      words.includes(" ") &&
      /^the /i.test(parts) &&
      !/^(?:old|former|previous|wrong|obsolete|legacy|incorrect|original) /i.test(
        name,
      ) &&
      name.slice(name.indexOf(" ") + 1) === words;
    if (subject !== ref && name !== words && !qualified) continue;
    const value = percent ? raw + "%" : raw;
    // Do not equate distinct text literals such as release numbers 1.10
    // and 1.1. Only normalize explicitly marked percentages.
    if (
      value !== claim &&
      !(
        (value.endsWith("%") || claim.endsWith("%")) &&
        claimKey(value, false) === claimKey(claim, false)
      )
    )
      return false;
    found = true;
  }
  return found;
}
