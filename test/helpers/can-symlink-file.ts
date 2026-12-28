import {
  lstatSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A directory junction cannot stand in for a file symlink. Windows CI
// supports native links, but local users may lack the privilege.
export const canSymlinkFile = (() => {
  const dir = mkdtempSync(join(tmpdir(), "osi-symlink-cap-"));
  try {
    const target = join(dir, "target");
    const link = join(dir, "link");
    writeFileSync(target, "probe");
    try {
      symlinkSync(target, link);
    } catch (err) {
      if (
        process.platform === "win32" &&
        !process.env.GITHUB_ACTIONS &&
        err instanceof Error &&
        "code" in err &&
        (err.code === "EPERM" || err.code === "EACCES")
      ) {
        console.warn(`Skipping native file symlink tests (${err.code}).`);
        return false;
      }
      throw err;
    }
    if (!lstatSync(link).isSymbolicLink())
      throw new Error("Expected a native file symlink");
    return true;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
})();
