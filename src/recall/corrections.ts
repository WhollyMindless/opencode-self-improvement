// When an unkeyed memory can correct one keyed to the requested file.
import type { Memory } from "../store/model/memory.ts";
import { type fileQuery, splitNames } from "./file-match.ts";
import { type fileContext, words } from "./score.ts";

export interface CorrectionRule {
  /** Rows keyed to the requested file. */
  anchors: ReadonlySet<Memory>;
  /** An unkeyed row whose prose answers the rest of the query. */
  supported(m: Memory): boolean;
  /** Whether the correction avoids naming a file its original does not. */
  compatible(original: Memory, correction: Memory): boolean;
}

/**
 * File keys are optional, so a correction can arrive without one. Its text
 * then has to connect it to the query: two different query words, from two
 * concepts, that are not part of the path. This never admits a row. It only
 * lets recency decide between copies that are already hits.
 *
 * Applies to a query naming a single qualified path. With several paths, or
 * a bare filename, nothing says which file an unkeyed row would describe.
 */
export function correctionRule(
  files: ReturnType<typeof fileQuery>,
  context: ReturnType<typeof fileContext>,
  hits: { m: Memory; rank: number; nested: boolean }[],
): CorrectionRule | undefined {
  const named = [...files.paths.values()].flatMap((paths) => [...paths]);
  if (named.length !== 1) return;
  const [path, token] = named[0]!;
  if (!path.includes("/")) return;
  // The query's own spelling keeps the word boundaries of a camelCase name.
  const concepts = context.outside(token);
  if (concepts.length < 2) return;
  const anchors = new Set<Memory>();
  for (const { m, rank, nested } of hits)
    if (rank >= 2 && !nested) anchors.add(m);
  if (!anchors.size) return;
  const base = path.slice(path.lastIndexOf("/") + 1);
  const own = new Set([path, base, base.replace(/\.[^.]*$/, "")]);
  const cache = new Map<Memory, ReturnType<typeof splitNames>>();
  const split = (m: Memory) => {
    let parts = cache.get(m);
    if (!parts) {
      parts = splitNames(m.content, own);
      cache.set(m, parts);
    }
    return parts;
  };
  return {
    anchors,
    supported(m) {
      if (m.files?.length) return false;
      const content = new Set(words(split(m).prose));
      const found = concepts
        .map((concept) => [...concept].filter((word) => content.has(word)))
        .filter((matches) => matches.length);
      // Compound terms can put one word in two concepts.
      return found.length >= 2 && new Set(found.flat()).size >= 2;
    },
    compatible(original, correction) {
      const { names } = split(correction);
      if (!names.size) return true;
      const known = split(original).names;
      return [...names].every((name) => known.has(name));
    },
  };
}
