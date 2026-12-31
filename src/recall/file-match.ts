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
  // Read tools pass a single unquoted Windows path. A known suffix lets
  // us keep spaced directories with the path instead of scoring them as prose.
  const windowsPath =
    /^(?:[a-z]:[\\/]|\\\\)[^:*\r\n"<>|?]+$/i.test(trimmed) &&
    /\s/.test(trimmed) &&
    [...literal].some((key) => whole.endsWith("/" + key));
  if (literal.has(whole) || windowsPath) {
    add(whole, trimmed);
  } else {
    for (const part of trimmed.matchAll(PATH)) {
      const [match, , quoted] = part;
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
        const sole =
          tokens.length === 1 &&
          part.index === 0 &&
          /^[?!,;:]*$/.test(trimmed.slice(match.length));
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

// A basename alone is ambiguous, but a correction can identify the full
// queried path in its text. Compare complete tokens so a sibling won't count.
export function copyPriority(
  hit: ReturnType<typeof fileMatch>,
  content: string,
  bare: boolean,
) {
  if (hit.rank !== 1) return hit.rank;
  if (bare && hit.absolute) return 4;
  const qualified = hit.tokens.filter((t) => /[\\/]/.test(t)).map(normalize);
  if (qualified.length)
    for (const [part] of content.matchAll(REFERENCE))
      if (qualified.includes(normalize(part))) return 3;
  return 1;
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
>(ranked: T[], longQuery: (token: string) => boolean) {
  const literalScores = new Map<string, number>();
  for (const hit of ranked)
    if (hit.exactName)
      for (const name of hit.names)
        if (!literalScores.has(name)) literalScores.set(name, hit.score);
  if (!literalScores.size) return;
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
    if (hit.rank !== 1) continue;
    eligible.push(i);
    for (const name of hit.names) {
      // An absolute key can be the literal file under a checkout root.
      // Preserve a stronger prose match, but let the literal win a tie.
      if (hit.absolute && hit.score > (literalScores.get(name) ?? -1)) continue;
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
      for (const hit of matches) {
        if (hit.exactName !== exact) continue;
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
