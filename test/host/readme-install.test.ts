// The README is the install contract a new reader follows. This test takes the
// install line out of the page's own text — never out of a copy of the
// command elsewhere in the repo — and runs it in a scratch HOME, then asserts
// the host's tool list contains `memory_recall`. If the prose and the product
// disagree, this fails.
//
// smoke-latest supplies OPENCODE_BIN. Unit jobs without a host skip the live leg.
import { expect, test } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as harness from "../../e2e/support/harness.ts";

const ROOT = join(import.meta.dir, "..", "..");
const readme = readFileSync(join(ROOT, "README.md"), "utf8");
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const block = readme.match(/```sh\r?\n([\s\S]*?)```/);
const command = block?.[1].trim().split(/[ \t]+/) ?? [];

function installArgs() {
  expect(
    command,
    "expected the first sh block to install the published package",
  ).toEqual(["opencode", "plugin", "add", pkg.name]);
  return command.slice(1);
}

test("the front page leads with the published package install command", () => {
  installArgs();
});

test.skipIf(!harness.findOpencode())(
  "the OpenCode install line registers memory_recall in a scratch HOME",
  async () => {
    const args = installArgs();
    const fake = await harness.startFake();
    let guest: harness.Guest | undefined;
    try {
      // Placeholder plugin path: the project config is rewritten below so the
      // plugin comes from the global config via the documented install route.
      guest = harness.makeGuest(fake, "package-name-placeholder");
      const config = JSON.parse(
        readFileSync(join(guest.projDir, "opencode.json"), "utf8"),
      );
      delete config.plugins;
      writeFileSync(
        join(guest.projDir, "opencode.json"),
        JSON.stringify(config, null, 2),
      );
      const install = Bun.spawnSync([harness.resolveOpencode(), ...args], {
        cwd: guest.root,
        env: guest.env,
        stdin: "ignore",
        timeout: 60_000,
      });
      expect(
        install.exitCode,
        `${command.join(" ")}\n${install.stdout.toString().slice(0, 500)}\n${install.stderr.toString().slice(0, 500)}`,
      ).toBe(0);
      await fake.setSteps({
        "INSTALL::marker": [{ content: "INSTALL-DONE" }],
      });
      const run = await harness.turn(
        fake,
        guest,
        "INSTALL::marker hello",
        45_000,
      );
      expect(run.exit, run.stderr.slice(0, 500)).toBe(0);
      const loadFailure = harness.loadFailure(run);
      expect(loadFailure, run.stderr.slice(0, 500)).toBeUndefined();
      const tools = await harness.toolsOffered(fake);
      expect(
        tools,
        `the documented install line did not register memory_recall\n${JSON.stringify(run.events.slice(0, 3)).slice(0, 500)}`,
      ).toContain("memory_recall");
    } finally {
      if (guest) rmSync(guest.root, { recursive: true, force: true });
      fake.stop();
    }
  },
  120_000,
);
