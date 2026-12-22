import type { Memory } from "../store/model/memory.ts";

// Keep path punctuation out of prose. Quotes can delimit a single path
// containing spaces, and parentheses inside a path name route groups.
const PATH =
  /(?<!\S)(["'`])([^"'`\r\n]+)\1|(?:file:\/\/\/)?(?:[a-z]:(?=[\\/]))?[\p{L}\p{N}_.\\/+$@#()[\]-]+/giu;

function normalize(path: string): string {
  const normalized = path
    .replace(/^file:\/\/\/(?=[a-z]:)/i, "")
    .replace(/[\\/]+/g, "/")
    .replace(/^(?:\.\/)+/, "")
    .toLowerCase();
  let end = normalized.length;
  while (end && (normalized[end - 1] === "/" || normalized[end - 1] === "."))
    end--;
  return normalized.slice(0, end);
}

function basename(path: string) {
  return path.slice(path.lastIndexOf("/") + 1);
}

export function fileQuery(query: string, rows: readonly Memory[]) {
  const trimmed = query.trim();
  const whole = normalize(trimmed);
  const paths = new Map<string, Map<string, string>>();
  function add(path: string, raw: string) {
    if (path.length < 3) return;
    const name = basename(path);
    if (!paths.has(name)) paths.set(name, new Map());
    paths.get(name)?.set(path, raw);
  }
  // If the entire argument names a stored key, splitting it could turn
  // "my notes.md" into a different file called "notes.md".
  if (
    /[\s@]/.test(trimmed) &&
    rows.some((m) => m.files?.some((f) => normalize(f) === whole))
  ) {
    add(whole, trimmed);
  } else {
    for (const [match, , quoted] of trimmed.matchAll(PATH)) {
      const raw = quoted ?? match.replace(/^\(|\)$/g, "");
      const path = normalize(raw);
      if (match !== trimmed && !/[\\/]/.test(raw) && !path.includes("."))
        continue;
      add(path, raw);
      if (path.startsWith("@")) add(path.slice(1), raw);
    }
  }
  return { whole, paths, trimmed };
}

// Only a complete relative path may match below a checkout root.
// Sharing a basename never connects two different qualified paths.
export function fileMatch(
  query: ReturnType<typeof fileQuery>,
  files?: string[],
) {
  let rank = 0;
  let token = "";
  for (const file of files ?? []) {
    const key = normalize(file);
    if (key.length < 3) continue;
    if (key === query.whole) return { rank: 4, token: query.trimmed };
    for (const [path, raw] of query.paths.get(basename(key)) ?? []) {
      const [short, long] =
        key.length < path.length ? [key, path] : [path, key];
      if (key !== path && !long.endsWith(`/${short}`)) continue;
      const strength = !short.includes("/") ? 1 : key === path ? 3 : 2;
      if (strength > rank) {
        rank = strength;
        token = raw;
      }
    }
  }
  return { rank, token };
}

// In a mixed query a bare name only breaks ties between prose answers.
export function compareMatches(
  a: { rank: number; score: number },
  b: typeof a,
) {
  return (
    Math.max(1, b.rank) - Math.max(1, a.rank) ||
    b.score - a.score ||
    b.rank - a.rank
  );
}
