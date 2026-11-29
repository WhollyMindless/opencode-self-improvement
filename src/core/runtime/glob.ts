// Single-level filename matching for store listings, runtime-neutral.
//
// The store only ever asks one kind of question: "which names in THIS
// directory match `*.logfmt` (or `*`)". That is a `readdir` plus a filename
// predicate, so there is no dependency here. This module replaces `Bun.Glob`
// on the reachable store paths; test/portable/glob-parity.test.ts diffs it
// against `Bun.Glob` on the exact patterns and a fixture (dotfiles,
// subdirectories, a symlinked file, names with spaces) — that test is the
// contract, not this comment.
//
// Semantics pinned by the parity test, all matching Bun.Glob:
//   - names come back RELATIVE to `dir`, unsorted (callers sort);
//   - `*` and `?` do not match a leading dot (a pattern starting with "."
//     may); no `**`, and a pattern containing `/` or `**` throws rather than
//     silently matching differently than Bun would;
//   - only files by default; like Bun.Glob defaults, a symlink entry is NOT
//     a match (it is not followed), and `{ onlyFiles: false }` returns every
//     entry including directories and symlinks;
//   - a missing or non-directory `dir` throws (ENOENT / ENOTDIR), like
//     Bun.Glob.scan — callers pre-check or catch, and a silent [] would
//     read a broken store as an empty one.

import type { Dirent } from "node:fs";
import { readdirSync } from "node:fs";
import { readdir } from "node:fs/promises";

export interface GlobOptions {
  /** Default true: files only, like Bun.Glob's `onlyFiles`. */
  onlyFiles?: boolean;
}

function compile(pattern: string): RegExp {
  if (pattern.includes("/") || pattern.includes("**"))
    throw new Error(
      `listGlob supports single-level patterns only, got "${pattern}"`,
    );
  let re = "^";
  for (const ch of pattern) {
    if (ch === "*") re += "[^/]*";
    else if (ch === "?") re += "[^/]";
    else re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`${re}$`);
}

function keep(
  entry: Dirent,
  re: RegExp,
  pattern: string,
  onlyFiles: boolean,
): boolean {
  if (!re.test(entry.name)) return false;
  // Bun.Glob: `*` never matches a hidden name; the dot must be in the pattern.
  if (entry.name.startsWith(".") && !pattern.startsWith(".")) return false;
  if (!onlyFiles) return true;
  // Bun.Glob does not follow symlinks by default: a symlink entry is not a
  // file match, even when it points at one.
  return entry.isFile();
}

/** Async listing; throws ENOENT/ENOTDIR like `Bun.Glob(...).scan(dir)`. */
export async function listGlob(
  dir: string,
  pattern: string,
  opts: GlobOptions = {},
): Promise<string[]> {
  const onlyFiles = opts.onlyFiles ?? true;
  const re = compile(pattern);
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true }))
    if (keep(entry, re, pattern, onlyFiles)) out.push(entry.name);
  return out;
}

/** Sync listing; throws ENOENT/ENOTDIR like `Bun.Glob(...).scanSync({ cwd })`. */
export function listGlobSync(
  dir: string,
  pattern: string,
  opts: GlobOptions = {},
): string[] {
  const onlyFiles = opts.onlyFiles ?? true;
  const re = compile(pattern);
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }))
    if (keep(entry, re, pattern, onlyFiles)) out.push(entry.name);
  return out;
}
