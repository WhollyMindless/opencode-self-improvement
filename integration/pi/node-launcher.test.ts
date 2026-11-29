// Pi's published launcher is a Node program: `bin.pi` points at
// dist/bundle/cli.js, whose shebang is `#!/usr/bin/env node`, and the manifest
// declares engines.node >=22.19.0. The memory engine needs `bun:sqlite` for
// store locking, so this file pins what happens when the two meet — a new user
// installs the package and then launches Pi the way Pi told them to.
//
// The adapter must decline to load and say why. Throwing is not an option: Pi
// treats an extension load failure as fatal for the session, exits non-zero, and
// its only suggestion is to start Pi with extensions disabled.
//
// The Bun-launched control is installation.test.ts: it installs the same packed
// tarball and asserts every name in MEMORY_TOOLS is offered. Here the assertion
// is the opposite — the session runs and no memory tool appears.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import {
  type Fake,
  type Guest,
  MEMORY_TOOLS,
  makeGuest,
  REPO,
  startFake,
} from "../../e2e/support/harness.ts";
import { bunRequiredWarning } from "../../src/adapters/pi/extension.ts";

let fake: Fake;
const guests: Guest[] = [];

beforeAll(async () => {
  fake = await startFake();
});

afterAll(() => {
  for (const g of guests.splice(0))
    rmSync(g.root, { recursive: true, force: true });
  fake.stop();
});

const CLI = join(
  import.meta.dir,
  "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
);

/**
 * The interpreter real users have, not the one running this suite. Pi 1.7.0
 * declares engines.node >=22.19.0 and its bundle does not parse below Node 22 —
 * `node:module` has no `enableCompileCache` there — so an older Node is an
 * environment problem rather than a reason to skip: this is the only guard
 * against the adapter failing a Node-launched session again.
 */
function nodeLauncher(): string {
  const candidates = [process.env.PI_TEST_NODE, Bun.which("node")].filter(
    (n): n is string => Boolean(n),
  );
  for (const node of candidates) {
    const probe = Bun.spawnSync([node, "--version"], { stdout: "pipe" });
    const version = probe.stdout.toString().trim();
    const [major, minor] = version.replace(/^v/, "").split(".").map(Number);
    if (major > 22 || (major === 22 && minor >= 19)) return node;
    if (candidates.length === 1)
      throw new Error(
        `${node} reports ${version}; Pi 1.7.0 needs Node >=22.19.0 to load its own bundle. ` +
          "Set PI_TEST_NODE or install a supported Node.",
      );
  }
  throw new Error(
    `no Node >=22.19.0 found among ${candidates.join(", ") || "(none on PATH)"}`,
  );
}

async function run(args: string[], cwd: string, env: Record<string, string>) {
  const child = Bun.spawn(args, { cwd, env, stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => child.kill(), 180_000);
  try {
    const [exit, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { exit, stdout, stderr };
  } finally {
    clearTimeout(timer);
    child.kill();
    await child.exited;
  }
}

test("the Node launcher starts with the plugin installed: session alive, memory off, reason on stderr", async () => {
  const g = makeGuest(fake, REPO);
  guests.push(g);
  const agentDir = join(g.root, "agent");
  const consumer = join(g.root, "installed");
  mkdirSync(agentDir);
  mkdirSync(consumer);
  const node = nodeLauncher();
  const env = {
    ...g.env,
    USERPROFILE: g.env.HOME,
    // The Node that will run the session leads PATH, so anything Pi re-spawns
    // lands on the same interpreter instead of the suite's Bun or an old Node.
    PATH: `${dirname(node)}${delimiter}${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ""}`,
    PI_CODING_AGENT_DIR: agentDir,
    OPENAI_API_KEY: "fake-key",
  };

  // Packed and installed, not linked from the checkout: the published tarball
  // is the artifact a new user gets, and the load path differs.
  const archive = join(g.root, "memory.tgz");
  await run([process.execPath, "pm", "pack", "--filename", archive], REPO, env);
  await Bun.write(
    join(consumer, "package.json"),
    JSON.stringify({ private: true, type: "module" }),
  );
  await run(
    [process.execPath, "add", "--ignore-scripts", archive],
    consumer,
    env,
  );
  const installed = join(consumer, "node_modules", "opencode-self-improvement");
  await run([process.execPath, CLI, "install", installed], g.projDir, env);

  await Bun.write(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        fixture: {
          api: "openai-completions",
          baseUrl: `http://127.0.0.1:${fake.port}/v1`,
          apiKey: "fake-key",
          models: [
            {
              id: "scripted",
              name: "Scripted",
              reasoning: false,
              input: ["text"],
              contextWindow: 128000,
              maxTokens: 4096,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            },
          ],
        },
      },
    }),
  );

  fake.setSteps({ "NODELAUNCH::turn": [{ content: "NODE-OK" }] });
  await fake.reset();
  const turn = await run(
    [
      node,
      CLI,
      "--no-skills",
      "--no-session",
      "--model",
      "fixture/scripted",
      "--system-prompt",
      "You are an AI agent. Follow the requested tool calls.",
      "--mode",
      "json",
      "--print",
      "NODELAUNCH::turn reply with exactly NODE-OK",
    ],
    g.projDir,
    env,
  );

  // The host must come up. Before this change the child exited 1 with zero
  // events and "Hint: Start without extensions using \"pi -ne\"".
  expect(turn.exit, `stdout:\n${turn.stdout}\nstderr:\n${turn.stderr}`).toBe(0);
  expect(turn.stdout).toInclude("NODE-OK");

  expect(turn.stderr).toInclude(bunRequiredWarning(realpathSync(CLI)));

  // Declining has to be total: a half-registered plugin is the degraded state
  // this repo refuses elsewhere. Native tools must still be present, or the
  // empty-memory-tool assertion would also pass on a session with no tools.
  const requests = await fake.requests();
  const offered = requests.flatMap((r: any) =>
    (r.tools ?? []).map((t: any) => t.function?.name ?? ""),
  );
  expect(
    offered.length,
    JSON.stringify(requests).slice(0, 500),
  ).toBeGreaterThan(0);
  expect(offered.filter((n: string) => MEMORY_TOOLS.includes(n))).toEqual([]);
});
