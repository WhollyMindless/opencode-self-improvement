import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import type { CaptureLifetime } from "opencode-self-improvement/host";

// Audited npm 0.2.2-rc.5 artifacts: profile boot calls this controller with its
// default 5s whole-application ceiling. Hash the launcher AND implementation,
// not merely a version or an exported constant that may disagree with dispatch.
const artifacts = {
  "bin.js": "36f86742e0c3cc1c3b2dbaa6582ee00b0c37bc4f5a190f7531b5303bf3efb6d9",
  "bin-CwxESKe-.js":
    "6d6f81facede1b4abe66e69ee570caf74e9f6aaa1de354568be2debe1109f266",
  "profile-boot.js":
    "a21b184b267566b72081313cbd3a879bf6d40e7a70e9801fad9d84bd01432e8a",
  "profile-boot-QhDEDXsF.js":
    "c7ff07e9b156cddb762cc7b2b32b6499880b73eef4c52281ee0d8af792f57878",
};

/** No private host imports/execution. An unfamiliar launcher disables capture. */
export async function installedLifetime(): Promise<CaptureLifetime> {
  if (!process.argv[1]) throw new Error("Unverified dsh launcher");
  const require = createRequire(resolve(process.argv[1]));
  const manifest = require.resolve("@deepseek-ai/dsh/package.json");
  if (
    (await realpath(process.argv[1])) !==
    (await realpath(join(dirname(manifest), "lib", "bin.js")))
  ) {
    throw new Error("Unverified dsh launcher");
  }
  const verify = async () => {
    const pkg = JSON.parse(await readFile(manifest, "utf8"));
    if (pkg.name !== "@deepseek-ai/dsh" || pkg.version !== "0.2.2-rc.5") {
      throw new Error("Unverified dsh release");
    }
    for (const [file, expected] of Object.entries(artifacts)) {
      const bytes = await readFile(join(dirname(manifest), "lib", file));
      if (createHash("sha256").update(bytes).digest("hex") !== expected) {
        throw new Error("Unverified dsh shutdown implementation");
      }
    }
    return { shutdownGrantMs: 5_000 };
  };
  await verify();
  return { shutdownGrantMs: 5_000, verify };
}
