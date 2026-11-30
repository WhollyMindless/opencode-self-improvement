// File primitives that run on both runtimes. Dev and tests keep running on
// Bun; this module exists so a Node-launched host (Pi's published launcher,
// oh-my-pi's) can load the engine. Every call maps 1:1 onto `node:fs`, so
// there is no second behavior to test — what used to break under Node was
// `Bun.file`/`Bun.write` resolving to nothing in the host process.

import { stat } from "node:fs/promises";
import { readFile, writeFile } from "node:fs/promises";

/**
 * UTF-8 whole-file read. Throws like `readFile`; callers already handle it.
 * Like `Bun.file(p).text()` and unlike raw `readFile(p, "utf8")`, a leading
 * BOM is stripped: a JSON file saved by a Windows editor must still parse.
 */
export async function readTextFile(path: string | URL): Promise<string> {
  const text = await readFile(path, "utf8");
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * Write bytes into a destination the CALLER has already made private — an
 * `open(..., "wx", 0o600)` placeholder or a `preparePrivateFile` file. The
 * privacy contract of the store is that sensitive bytes never land in a
 * destination that is not yet 0600, and test/store/store-permissions.test.ts
 * pins "private BEFORE the write", not "chmod after". One named call site
 * keeps that observable: production pays one indirect call and never installs
 * the seam.
 */
let privateWrite = (
  path: string,
  content: string | Uint8Array,
): Promise<void> => writeFile(path, content);

export async function writePrivateBytes(
  path: string,
  content: string | Uint8Array,
): Promise<void> {
  await privateWrite(path, content);
}

/** Test seam for the publication writers (see store-permissions tests). */
export function setPrivateWriteForTests(
  fn?: (path: string, content: string | Uint8Array) => Promise<void>,
): void {
  privateWrite = fn ?? ((p, c) => writeFile(p, c));
}

/**
 * Is this a readable FILE? Matches `Bun.file(p).exists()`: a directory is
 * false (the Bun abstraction is file-typed), a symlink is judged by what it
 * points at, any stat failure is false.
 */
export async function fileExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}
