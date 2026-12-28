import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export { canSymlinkFile as canPlaceSymlink } from "./can-symlink-file.ts";

const windows = process.platform === "win32";

// Exercise the same script path and minimal environment as runCertificate.
// A Windows sh launcher on PATH need not understand native paths.
function checkShell(dir: string): boolean {
  if (!windows) return true;
  const script = join(dir, "probe.sh");
  writeFileSync(
    script,
    'for cmd in env grep sleep touch; do command -v "$cmd" >/dev/null || exit 1; done\necho ready\n',
  );
  const result = spawnSync("sh", [script], {
    env: { PATH: process.env.PATH ?? "", REPO_DIR: dir },
    encoding: "utf8",
    timeout: 5000,
  });
  if (result.status === 0 && result.stdout.trim() === "ready") return true;
  const hint =
    "Certificate tests need sh and Unix utilities. Add Git for Windows' usr/bin to PATH.";
  if (process.env.GITHUB_ACTIONS) throw new Error(hint);
  console.warn(`[certificate tests] Skipping shell cases. ${hint}`);
  return false;
}

// The swapper needs both tools. The separate CI identity check runs ln
// under the inherited job environment without the swapper's MSYS override.
export function swapperEnv() {
  return windows
    ? { ...process.env, MSYS: "winsymlinks:nativestrict" }
    : process.env;
}

export function hasSwapperTools(): boolean {
  if (!windows) return true;
  const result = spawnSync(
    "sh",
    ["-ec", "command -v ln >/dev/null && command -v rm >/dev/null"],
    { env: swapperEnv(), timeout: 5000 },
  );
  return result.status === 0;
}

export const canRunShell = (() => {
  const dir = mkdtempSync(join(tmpdir(), "osi-cert-probe-"));
  try {
    return checkShell(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
})();
