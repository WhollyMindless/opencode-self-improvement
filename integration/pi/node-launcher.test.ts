// Pi's published launcher is a Node program: `bin.pi` points at
// dist/bundle/cli.js, whose shebang is `#!/usr/bin/env node`, and the manifest
// declares engines.node >=22.19.0. A new user installs this package and then
// launches Pi the way Pi told them to — with Node. (#612)
//
// This file pins that contract: the Node-launched session must come up with
// memory ON. The store runs on `node:sqlite` and the file, glob and process
// primitives are Node-native, so no Bun is involved anywhere in this test's
// session — the suite's runner being Bun is an accident of the dev machine,
// not part of the runtime story.
//
// The Bun-launched control is installation.test.ts: it installs the same
// packed tarball and asserts every name in MEMORY_TOOLS is offered. This file
// asserts the SAME thing through the Node interpreter. If these two ever
// disagree, the difference is the bug.

import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { delimiter, dirname, join } from "node:path";
import {
  type Fake,
  type Guest,
  MEMORY_TOOLS,
  makeGuest,
  REPO,
  startFake,
} from "../../e2e/support/harness.ts";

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

test("the Node launcher starts with the plugin installed: session alive, memory ON", async () => {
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
  // is the artifact a new user gets, and the load path differs. In particular
  // the extension loads from INSIDE node_modules, so anything that only works
  // from a source checkout fails here.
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

  // The grounded write: `read` puts a token into a session tool result, and
  // `memory_remember` quotes it, so the write gate can honour the row. This
  // single turn exercises the whole write chain INSIDE the Node process:
  // tool dispatch, the gate, the store lock on node:sqlite (BEGIN IMMEDIATE
  // is the correctness mechanism), and the atomic publish + rename. Before
  // #612 this turn was the failure mode in #571: print mode could not write.
  const token = `node-grounded-${Date.now()}`;
  const groundFile = join(g.projDir, "ground.txt");
  writeFileSync(groundFile, `ground token: ${token}\n`);
  const toolCall = (id: string, name: string, args: unknown) => ({
    tool_calls: [
      {
        id,
        type: "function",
        function: { name, arguments: JSON.stringify(args) },
      },
    ],
  });
  fake.setSteps({
    "NODELAUNCH::turn": [
      toolCall("node-read", "read", { path: groundFile }),
      toolCall("node-remember", "memory_remember", {
        type: "learning",
        scope: "pi-node",
        content: `When a Pi session runs on Node, the store is writable: ${token}.`,
      }),
      { content: "NODE-OK" },
    ],
  });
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

  // The host must come up. Two failure eras are pinned by this one expect:
  // the adapter throwing at load (exit 1, zero events, "Hint: Start without
  // extensions"), and the adapter declining to load on Node (exit 0 with a
  // warning and no memory — the #615 stopgap this PR retires).
  expect(turn.exit, `stdout:\n${turn.stdout}\nstderr:\n${turn.stderr}`).toBe(0);
  expect(turn.stdout).toInclude("NODE-OK");
  expect(turn.stderr).not.toInclude("disabled");

  // Memory ON: the same MEMORY_TOOLS set installation.test.ts pins under Bun.
  const requests = await fake.requests();
  const offered = requests.flatMap((r: any) =>
    (r.tools ?? []).map((t: any) => t.function?.name ?? ""),
  );
  expect(
    offered.length,
    JSON.stringify(requests).slice(0, 500),
  ).toBeGreaterThan(0);
  for (const name of MEMORY_TOOLS)
    expect(
      offered.includes(name),
      `missing ${name} from ${offered.join(",")}`,
    ).toBe(true);

  // The row landed: a day file in the guest store carries the token, written
  // by the Node process through node:sqlite lock + atomic publish.
  const rows = readdirSync(g.memoryDir)
    .filter((n) => n.endsWith(".logfmt"))
    .flatMap((n) => readFileSync(join(g.memoryDir, n), "utf8").split("\n"))
    .filter((l) => l.includes(token));
  expect(
    rows.length,
    `token ${token} not found in store; files: ${readdirSync(g.memoryDir).join(",")}`,
  ).toBeGreaterThan(0);
});
