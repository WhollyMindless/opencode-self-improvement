import assert from "node:assert/strict";
import { isAbsolute, join } from "node:path";
import {
  type LifecycleHandlers,
  type MemoryHost,
  type MemoryTool,
  setupMemory,
} from "opencode-self-improvement/host";

const mode = process.argv[2];
assert(
  mode === "write" ||
    mode === "exchange" ||
    mode === "restart" ||
    mode === "foreign",
);
assert.equal("Bun" in globalThis, mode !== "exchange");
// Keep the runner's spelling of Windows short paths across both runtimes.
const work = process.argv[3];
assert(work && isAbsolute(work), "expected an absolute work directory");
assert.equal(process.env.OPENCODE_MEMORY_DIR, join(work, "shared-memory"));
const directory = join(work, mode === "foreign" ? "other" : "project");
const tools = new Map<string, MemoryTool>();
let handlers: LifecycleHandlers | undefined;
const host: MemoryHost = {
  apiVersion: "0.1.0",
  harness: mode === "exchange" ? "node-peer" : "bun-peer",
  capabilities: {
    tools: true,
    identityEvents: true,
    usageReceipts: false,
    toolEvents: true,
    promptEvents: true,
    context: {
      system: true,
      toolResults: false,
      observedToolResults: false,
      promptDependentCache: "unknown",
    },
    compaction: "unavailable",
    shutdown: { cooperative: "awaited", forcedExit: "no-cleanup" },
  },
  tools: {
    directories: { fromSession: async () => directory },
    async registerTools(register) {
      register({ add: (tool) => tools.set(tool.name, tool) });
    },
  },
  lifecycle: {
    async register(value) {
      handlers = value;
      return { async dispose() {} };
    },
  },
  capture: { subscribedEvents: [] },
};

const facts = {
  juniper:
    "When juniper deployment reports a stale manifest: rebuild the project manifest using the cobalt queue before retrying the release.",
  marigold:
    "When marigold tooling reports an expired cache: refresh the shared cache using the saffron command before repeating the operation.",
  spruce:
    "When spruce imports reject the inventory schema: regenerate the local warehouse index with the bronze compiler.",
  violet:
    "When violet backups lose the archive checksum: verify the snapshot with the amber utility before restoring files.",
};
const query =
  "juniper deployment stale manifest, marigold tooling expired cache, spruce inventory schema and violet archive checksum";
const sessionID = `shared-${mode}`;
const runtime = await setupMemory(host, {
  directory,
  options: { autoCapture: false },
});
try {
  assert(handlers);
  handlers.identity({ sessionID, directory });
  const invoke = async (name: string, args: unknown, callID = name) => {
    const tool = tools.get(name);
    assert(tool, name);
    return (await tool.execute(args, { sessionID, callID })).content;
  };
  if (mode !== "write") {
    // Inspect automatic injection before a recall call can influence context.
    const system: string[] = [];
    await handlers.prompt({ sessionID, text: query });
    await handlers.context({
      sessionID,
      observedResults: [],
      appendSystem: (text) => system.push(text),
    });
    const recall = await invoke("memory_recall", {
      query,
      limit: Object.keys(facts).length,
    });
    const expected = {
      exchange: ["juniper", "marigold"],
      restart: ["juniper", "marigold", "spruce", "violet"],
      foreign: ["marigold", "violet"],
    };
    for (const [channel, text] of Object.entries({
      injection: system.join("\n"),
      recall,
    })) {
      for (const [scope, fact] of Object.entries(facts)) {
        assert.equal(
          text.includes(fact),
          expected[mode].includes(scope),
          `${mode} ${channel}: ${scope}`,
        );
      }
    }
  }
  if (mode === "write" || mode === "exchange") {
    await handlers.afterTool({
      sessionID,
      callID: "observation",
      tool: "read",
      args: {},
      text: "observed",
      metadata: {},
      appendResult: () => false,
    });
    const remember = async (scope: keyof typeof facts, global: boolean) => {
      const result = await invoke(
        "memory_remember",
        {
          type: "learning",
          scope,
          content: facts[scope],
          status: "settled",
          global,
        },
        scope,
      );
      assert.match(result, /^Remembered:/);
    };
    if (mode === "write") {
      await remember("juniper", false);
      await remember("marigold", true);
    } else {
      await remember("spruce", false);
      await remember("violet", true);
    }
  }
} finally {
  await runtime.dispose();
}
