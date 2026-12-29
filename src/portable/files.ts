import { createHash } from "node:crypto";
import { normalizeDirPath, type RepoScope } from "../identity/repokey.ts";
import { MAX_FILES, MAX_FILE_CHARS } from "../store/model/memory.ts";
import { flattenMemoryText } from "../store/sanitize.ts";
import { containsSecret } from "../store/secrets.ts";

// Only relative search hints travel between machines. Ignore individual
// unsafe keys rather than creating a searchable "[redacted]" alias.
export function portableFiles(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const keys = new Set<string>();
  for (const key of value) {
    if (
      typeof key !== "string" ||
      !key ||
      key.length > MAX_FILE_CHARS ||
      key !== key.trim() ||
      /^[\\/~]|[:,]|(?:^|[\\/])\.\.(?:[\\/]|$)/.test(key) ||
      flattenMemoryText(key) !== key ||
      containsSecret(key)
    )
      continue;
    keys.add(key);
    if (keys.size === MAX_FILES) break;
  }
  return keys.size ? [...keys] : undefined;
}

// Only resolve the local checkout, never a path supplied by the file. Old
// directory keys folded case, so require the owner's exact path for those
// stamps and for directory keys that could collide with a legacy sibling.
export function fileOwner(scope: RepoScope) {
  const local = normalizeDirPath(scope.path);
  const hash = (path: string) =>
    createHash("sha1").update(path).digest("hex").slice(0, 12);
  const pathKey = hash(local);
  const legacyKey = hash(local.toLowerCase());
  return (repo: string, path?: string) =>
    scope.key === pathKey
      ? path === scope.path && (repo === pathKey || repo === legacyKey)
      : repo === scope.key;
}
