// Keep path punctuation out of the prose tokenizer and its concept counts.
const PATH = /(?:[a-z]:(?=[\\/]))?[\p{L}\p{N}_.\\/+$@[\]-]+/giu;

function normalize(path: string): string {
  return path
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/)+/, "")
    .toLowerCase();
}

export function fileQuery(query: string) {
  const paths: string[] = [];
  const trimmed = query.trim();
  const rest = trimmed.replace(PATH, (token) => {
    const path = normalize(token.replace(/\.$/, ""));
    if (path.length < 3 || (token !== trimmed && !/[./]/.test(path)))
      return token;
    paths.push(path);
    return " ";
  });
  return { paths, rest };
}

// Prefer exact keys, then complete relative paths, then bare filenames.
// Two qualified paths sharing only a tail can belong to different packages.
export function fileMatchRank(paths: string[], files?: string[]): number {
  if (!files?.length || !paths.length) return 0;
  let best = 0;
  for (const file of files) {
    const key = normalize(file);
    for (const path of paths) {
      if (key === path) return 3;
      const [short, long] =
        key.length < path.length ? [key, path] : [path, key];
      if (short.length >= 3 && long.endsWith(`/${short}`))
        best = Math.max(best, short.includes("/") ? 2 : 1);
    }
  }
  return best;
}
