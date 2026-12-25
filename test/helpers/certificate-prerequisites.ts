import { spawnSync } from "node:child_process";
import {
  lstatSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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

// Only the swapper uses these tools. Its shell inherits the job environment.
export function swapperEnv() {
  return windows
    ? { ...process.env, MSYS: "winsymlinks:nativestrict" }
    : process.env;
}

function checkSwapperTools(): boolean {
  if (!windows) return true;
  const result = spawnSync(
    "sh",
    ["-ec", "command -v ln >/dev/null && command -v rm >/dev/null"],
    { env: swapperEnv(), timeout: 5000 },
  );
  if (result.status === 0) return true;
  const hint = "The certificate swapper needs ln and rm on PATH.";
  if (process.env.GITHUB_ACTIONS) throw new Error(hint);
  console.warn(`[certificate tests] Skipping the swapper. ${hint}`);
  return false;
}

function checkSymlink(dir: string): boolean {
  const target = join(dir, "target");
  const link = join(dir, "link");
  writeFileSync(target, "x");
  try {
    symlinkSync(target, link);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (
      !windows ||
      process.env.GITHUB_ACTIONS ||
      (code !== "EPERM" && code !== "EACCES")
    )
      throw error;
    console.warn(
      `[certificate tests] Skipping native symlink cases (${code}).`,
    );
    return false;
  }
  if (!lstatSync(link).isSymbolicLink())
    throw new Error("Expected a native symlink");
  return true;
}

export const { canRunShell, canPlaceSymlink, hasSwapperTools } = (() => {
  const dir = mkdtempSync(join(tmpdir(), "osi-cert-probe-"));
  try {
    const canRunShell = checkShell(dir);
    return {
      canRunShell,
      hasSwapperTools: canRunShell && checkSwapperTools(),
      canPlaceSymlink: checkSymlink(dir),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
})();
