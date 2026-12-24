import assert from "node:assert/strict";
import { join } from "node:path";
import {
  type LifecycleHandlers,
  type MemoryHost,
  type MemoryTool,
  setupMemory,
} from "opencode-self-improvement/host";

const mode = process.argv[2];
assert(["write", "exchange", "restart", "foreign"].includes(mode));
assert.equal("Bun" in globalThis, mode !== "exchange");
const work = join(import.meta.dirname, "..");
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

const project =
  "When juniper deployment reports a stale manifest: rebuild the project manifest using the cobalt queue before retrying the release.";
const globalFact =
  "When marigold tooling reports an expired cache: refresh the shared cache using the saffron command before repeating the operation.";
const query =
  "juniper deployment stale manifest and marigold tooling expired cache";
const sessionID = `shared-${mode}`;
const runtime = await setupMemory(host, {
  directory,
  options: { autoCapture: false },
});
try {
  assert(handlers);
  handlers.identity({ sessionID, directory });
  const invoke = async (name: string, args: unknown) => {
    const tool = tools.get(name);
    assert(tool, name);
    return (await tool.execute(args, { sessionID, callID: name })).content;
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
    const recall = await invoke("memory_recall", { query });
    for (const [channel, text] of Object.entries({
      injection: system.join("\n"),
      recall,
    })) {
      assert.equal(
        text.includes(project),
        mode !== "foreign",
        `${mode} ${channel}: project`,
      );
      assert.equal(
        text.includes(globalFact),
        mode !== "exchange",
        `${mode} ${channel}: global`,
      );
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
    const global = mode === "exchange";
    const result = await invoke("memory_remember", {
      type: "learning",
      scope: global ? "marigold" : "juniper",
      content: global ? globalFact : project,
      status: "settled",
      global,
    });
    assert.match(result, /^Remembered:/);
  }
} finally {
  await runtime.dispose();
}
