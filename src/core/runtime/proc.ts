// Synchronous subprocess runs (git probes, capability probes), runtime-neutral.
//
// Shape mirrors what the callers used from `Bun.spawnSync`: `exitCode`
// (null when the process never ran or was signal-killed), `stdout`/`stderr`
// as Buffers or null. Unlike Node's raw `spawnSync` there is no 1 MB
// `maxBuffer` cliff: `git ls-files -z` on a large repository must not be
// silently truncated into a wrong file list — a truncated list reads as
// "these files do not exist", which is a correctness bug, not a perf one.

import { spawnSync } from "node:child_process";

const MAX_OUTPUT_BYTES = 32 * 1024 * 1024;

export interface SyncResult {
  exitCode: number | null;
  stdout: Buffer | null;
  stderr: Buffer | null;
}

export function runCommandSync(
  cmd: string[],
  opts: {
    cwd: string;
    /** Milliseconds; the child is killed and exitCode is null on expiry. */
    timeout?: number;
    /** Default "pipe"; "ignore" drops stderr like Bun's `stderr: "ignore"`. */
    stderr?: "pipe" | "ignore";
  },
): SyncResult {
  const r = spawnSync(cmd[0]!, cmd.slice(1), {
    cwd: opts.cwd,
    timeout: opts.timeout,
    maxBuffer: MAX_OUTPUT_BYTES,
    stdio: ["ignore", "pipe", opts.stderr === "ignore" ? "ignore" : "pipe"],
  });
  return {
    exitCode: r.status ?? null,
    stdout: r.stdout ?? null,
    stderr: r.stderr ?? null,
  };
}
