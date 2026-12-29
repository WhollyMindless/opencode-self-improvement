import type { Memory } from "../store/model/memory.ts";

// Keep path punctuation out of prose. Quotes can delimit a single path
// containing spaces, and parentheses inside a path name route groups.
const PATH =
  /(?<!\S)(["'`])([^"'`\r\n]+)\1|(?:file:\/\/\/|\*\*[\\/])?(?:[a-z]:(?=[\\/]))?[\p{L}\p{N}_.\\/+$@#()[\]-]+/giu;

const REFERENCE =
  /(?:file:\/\/\/|\*\*[\\/])?(?:[a-z]:(?=[\\/]))?(?:[\p{L}\p{N}_.\\/+$@[\]-]|\([^()\\/\s]+\)(?=[\\/]))+/giu;

function normalize(path: string): string {
  const normalized = path
    .replace(/^file:\/\/\/(?=[a-z]:)/i, "")
    .replace(/^file:\/\/(?=\/)/i, "")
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
  let whole = normalize(trimmed);
  const literal = new Set<string>();
  for (const row of rows)
    for (const file of row.files ?? []) literal.add(normalize(file));
  const paths = new Map<string, Map<string, string>>();
  function add(path: string, raw: string) {
    if (path.length < 3) return;
    const name = basename(path);
    if (!paths.has(name)) paths.set(name, new Map());
    paths.get(name)?.set(path, raw);
  }
  // Keep stored keys intact before interpreting quotes as shell commands,
  // parentheses as diagnostics, or a leading @ as a file mention.
  if (literal.has(whole)) {
    add(whole, trimmed);
  } else {
    for (const [match, , quoted] of trimmed.matchAll(PATH)) {
      const raw = quoted ?? match;
      // Quotes also wrap commands. Keep a spaced path intact only when
      // the stored key agrees across a complete directory boundary.
      const normalized = normalize(raw);
      const spaced =
        quoted &&
        /\s/.test(raw) &&
        [...literal].some(
          (key) =>
            normalized.endsWith("/" + key) || key.endsWith("/" + normalized),
        );
      const tokens =
        spaced || literal.has(normalized)
          ? [raw]
          : (raw.match(REFERENCE) ?? []);
      for (const token of tokens) {
        let path = normalize(token);
        const sole = match === trimmed && tokens.length === 1;
        if (
          !sole &&
          !/[\\/]/.test(token) &&
          !path.includes(".") &&
          !path.startsWith("@")
        )
          continue;
        if (path.startsWith("@") && !literal.has(path)) path = path.slice(1);
        if (sole) whole = path;
        if (path.startsWith("**/")) path = path.slice(3);
        add(path, token);
      }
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
  let exactName = false;
  let absolute = false;
  const tokens: string[] = [];
  const names: string[] = [];
  let exact = "";
  let multiple = false;
  for (const file of files ?? []) {
    const key = normalize(file);
    if (key.length < 3) continue;
    if (key === query.whole)
      return {
        rank: 4,
        token: query.trimmed,
        tokens: [query.trimmed],
        names,
        absolute: false,
        multiple: false,
        exactName: false,
      };
    for (const [path, raw] of query.paths.get(basename(key)) ?? []) {
      const [short, long] =
        key.length < path.length ? [key, path] : [path, key];
      if (key !== path && !long.endsWith(`/${short}`)) continue;
      tokens.push(raw);
      const strength = !short.includes("/") ? 1 : key === path ? 3 : 2;
      if (strength === 3) {
        if (exact && exact !== key) multiple = true;
        exact = key;
      }
      const literalName = strength === 1 && key === path;
      if (strength < rank) continue;
      if (strength > rank || (literalName && !exactName)) {
        rank = strength;
        token = raw;
        exactName = literalName;
        absolute = false;
        names.length = 0;
      }
      if (strength === 1 && literalName === exactName) {
        absolute ||= /^(?:[a-z]:)?\//.test(key);
        names.push(raw);
      }
    }
  }
  return { rank, token, tokens, names, multiple, exactName, absolute };
}

// Only exchange slots for the same filename. A global boost would move
// unrelated prose down, and a pairwise exception would break sort transitivity.
export function preferExactNames<
  T extends {
    rank: number;
    names: string[];
    exactName: boolean;
    absolute: boolean;
    score: number;
  },
>(
  ranked: T[],
  longQuery: (token: string) => boolean,
  displaced?: Map<number, number>,
) {
  if (!ranked.some((hit) => hit.exactName)) return;
  // A row naming two files connects their competing slots. Partition each
  // connected set once, so neither file order nor a second swap loses a hit.
  const owner = new Map<string, number>();
  const parent = new Map<number, number>();
  function root(i: number) {
    while (parent.has(i)) {
      const next = parent.get(i)!;
      parent.set(i, parent.get(next) ?? next);
      i = next;
    }
    return i;
  }
  const eligible: number[] = [];
  for (const [i, hit] of ranked.entries()) {
    // Without the checkout root, an absolute key might be the exact file.
    if (hit.rank !== 1 || hit.absolute) continue;
    eligible.push(i);
    for (const name of hit.names) {
      // In prose only break ties. In short lookups prefer the literal name.
      const key = longQuery(name) ? `${hit.score}:${name}` : `*:${name}`;
      const first = owner.get(key);
      if (first === undefined) owner.set(key, i);
      else {
        const a = root(first);
        const b = root(i);
        if (a !== b) parent.set(Math.max(a, b), Math.min(a, b));
      }
    }
  }
  const groups = new Map<number, number[]>();
  for (const i of eligible) {
    const group = root(i);
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group)!.push(i);
  }
  for (const slots of groups.values()) {
    const matches = slots.map((i) => ranked[i]);
    let next = 0;
    for (const exact of [true, false])
      for (const [j, hit] of matches.entries()) {
        if (hit.exactName !== exact) continue;
        if (next > j) displaced?.set(slots[j], slots[next]);
        ranked[slots[next++]] = hit;
      }
  }
}

type Match = { rank: number; score: number };

// A mixed query can name a file shared by many rows. Only an unambiguous
// best file hit gets priority over prose. Pure lookups keep path ordering.
export function matchOrder(query: ReturnType<typeof fileQuery>, hits: Match[]) {
  const pure = query.paths.get(basename(query.whole))?.has(query.whole);
  let best = 1;
  let count = 0;
  for (const { rank } of hits) {
    if (rank > best) {
      best = rank;
      count = 0;
    }
    if (rank === best) count++;
  }
  const priority = (rank: number) =>
    pure || (rank === best && count === 1) ? Math.max(rank, 1) : 1;
  return (a: Match, b: Match) =>
    priority(b.rank) - priority(a.rank) || b.score - a.score || b.rank - a.rank;
}
