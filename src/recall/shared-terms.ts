// The query terms a row actually carries, for evidence display.
import type { Memory } from "../store/model/memory.ts";
import { fileMatch, fileQuery } from "./file-match.ts";
import { QUERY_STOPWORDS, haystack, words } from "./score.ts";

// A checkout path can contain spaces. Withhold the rest of that line from
// prose evidence on *every* credited row, even one matching only a suffix.
const ROOTED =
  /(?:[a-z]:[\\/]|(?<![\p{L}\p{N}_.\])-])(?:~\w*|\.\.)?[\\/](?=\S)|(?:\$[^\s$%\\/]+|%[^%\r\n\\/]+%)[\\/]).*/giu;

export function readEvidence(query: string, rows: Memory[]) {
  const prose = query.replace(ROOTED, " ");
  const terms = new Set<string>();
  for (const m of rows)
    for (const t of sharedTerms(query, m, 8, prose)) terms.add(t);
  // A direct lookup is covered by retaining the exact file key. Otherwise
  // redaction can also hide a prose match, even on a nonempty receipt.
  const redacted =
    prose !== query && !rows.every((m) => m.files?.includes(query.trim()));
  return { terms: [...terms], redacted };
}

export function sharedTerms(
  query: string,
  m: Memory,
  cap = 8,
  prose = query.replace(ROOTED, " "),
): string[] {
  if (cap <= 0) return [];
  const shared = new Set<string>();
  if (prose !== query && m.files?.length) {
    // Only a matched filename may contribute evidence from the hidden text.
    const lookup = fileQuery(query, [m]);
    const lastSeparator = Math.max(
      query.lastIndexOf("/"),
      query.lastIndexOf("\\"),
    );
    for (const key of m.files) {
      const { token } = fileMatch(lookup, [key]);
      // A space in a directory can split the lookup into several tokens.
      // Only the token spanning the final separator can name the file.
      if (
        !/[\\/]/.test(token) ||
        query.lastIndexOf(token) + token.length <= lastSeparator
      )
        continue;
      for (const term of words(key.split(/[\\/]/).at(-1) ?? ""))
        if (!QUERY_STOPWORDS.has(term)) shared.add(term);
    }
  } else if (m.files?.length) {
    // Keep direct relative keys intact, including route and package syntax.
    const path = query.trim().toLowerCase().replaceAll("\\", "/");
    if (
      path.length > 2 &&
      path.includes("/") &&
      /^@?[\p{L}\p{N}_.+/$ ()\[\]-]+$/u.test(path)
    )
      for (const key of m.files)
        if (key.toLowerCase().replaceAll("\\", "/") === path) return [path];
  }
  if (prose.trim() && shared.size < cap) {
    const hay = new Set(words(haystack(m)));
    for (const t of words(prose)) {
      if (!QUERY_STOPWORDS.has(t) && hay.has(t)) shared.add(t);
      if (shared.size === cap) break;
    }
  }
  return [...shared].slice(0, cap);
}
