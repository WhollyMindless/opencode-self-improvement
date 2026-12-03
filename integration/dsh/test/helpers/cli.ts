import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";

/** Install only published CLI artifacts; the lifetime audit needs no CLI dependencies. */
export function cliFixture(root: string): string {
  const npmCli = process.env.npm_execpath;
  assert.ok(npmCli, "Run tests through npm");
  const directory = join(root, "cli");
  mkdirSync(directory);
  const result = execFileSync(
    process.execPath,
    [
      npmCli,
      "pack",
      "@deepseek-ai/dsh@0.2.2-rc.5",
      "--ignore-scripts",
      "--json",
      "--pack-destination",
      directory,
    ],
    { encoding: "utf8", timeout: 60_000 },
  );
  const archive = JSON.parse(result)[0].filename;
  execFileSync("tar", ["-xf", join(directory, archive), "-C", directory]);
  return join(directory, "package", "lib", "bin.js");
}
