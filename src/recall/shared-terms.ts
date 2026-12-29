// The query terms a row actually carries, for evidence display.
import { type Memory } from "../store/model/memory.ts";
import { QUERY_STOPWORDS, haystack, words } from "./score.ts";

export function sharedTerms(query: string, m: Memory, cap = 8): string[] {
  // A direct lookup of a stored key is one shared term. Prose tokenization
  // loses Windows separators, route brackets and package prefixes. Never
  // record an unmatched checkout prefix or a surrounding prompt.
  if (m.files?.length && cap > 0) {
    const path = query.trim().toLowerCase().replaceAll("\\", "/");
    if (
      path.length > 2 &&
      path.includes("/") &&
      /^(?:[a-z]:\/|@)?[\p{L}\p{N}_.+/$ ()\[\]-]+$/u.test(path)
    )
      for (const key of m.files)
        if (key.toLowerCase().replaceAll("\\", "/") === path) return [path];
  }
  const q = new Set(words(query).filter((t) => !QUERY_STOPWORDS.has(t)));
  if (!q.size) return [];
  const hay = new Set(words(haystack(m)));
  const out: string[] = [];
  for (const t of q) {
    if (hay.has(t) && !out.includes(t)) out.push(t);
    if (out.length === cap) break;
  }
  return out;
}
