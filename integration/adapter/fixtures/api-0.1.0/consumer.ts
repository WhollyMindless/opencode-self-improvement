import assert from "node:assert/strict";
import {
  ADAPTER_API_VERSION,
  assertAdapterApiVersion,
  type ContextEvent,
  type HostCapabilities,
  type LifecycleHandlers,
  type MemoryHost,
  type MemoryRuntime,
  type MemorySetupOptions,
  type MemoryTool,
  memoryDirectory,
  readMemoryCommand,
  type SessionIdentity,
  setupMemory,
  type ToolCallContext,
  type ToolResultEvent,
} from "opencode-self-improvement/host";
import {
  ADAPTER_API_VERSION as STATUS_API_VERSION,
  assertAdapterApiVersion as assertStatusApiVersion,
  memoryStatusPaths,
  readBlockedWrites,
  readStatus,
} from "opencode-self-improvement/status";

assert.equal(ADAPTER_API_VERSION, "0.1.0");
assert.equal(STATUS_API_VERSION, "0.1.0");
assertAdapterApiVersion("0.1.0");
assertStatusApiVersion("0.1.0");
assert.throws(() => assertStatusApiVersion("0.2.0"), /Adapter API mismatch/);
assert.equal(memoryDirectory(), process.env.OPENCODE_MEMORY_DIR);
assert.equal(memoryStatusPaths().root, memoryDirectory());
for (const command of ["repo-init", "memory-report"] as const)
  assert((await readMemoryCommand(command)).length > 100);
assert.deepEqual(await readBlockedWrites({}), []);
assert.equal(await readStatus("never-created"), null);

const directory = process.argv[3];
assert(directory, "The consumer needs an isolated project directory");
const tools = new Map<string, MemoryTool>();
let handlers: LifecycleHandlers | undefined;
let disposed = 0;
const capabilities: Omit<HostCapabilities, "capture"> = {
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
};
const host: MemoryHost = {
  apiVersion: "0.1.0",
  harness: "external-fixture",
  capabilities,
  tools: {
    directories: { fromSession: async () => directory },
    async registerTools(register) {
      register({ add: (tool) => tools.set(tool.name, tool) });
    },
  },
  lifecycle: {
    async register(value) {
      handlers = value;
      return {
        async dispose() {
          disposed++;
        },
      };
    },
  },
  capture: { subscribedEvents: [] },
};
const config: MemorySetupOptions = {
  directory,
  options: { autoCapture: false },
};
await assert.rejects(
  setupMemory({ ...host, apiVersion: "0.0.0" }, config),
  /Adapter API mismatch/,
);
assert.equal(tools.size, 0);
assert.equal(Boolean(handlers), false);
const runtime: MemoryRuntime = await setupMemory(host, config);
const fact =
  "When azurite deployment reports a stale manifest: rebuild the project manifest using the cobalt queue before retrying the release.";
try {
  assert.equal(tools.size, 14);
  assert(handlers);
  const identity: SessionIdentity = { sessionID: "external", directory };
  handlers.identity(identity);
  const context: ToolCallContext = {
    sessionID: identity.sessionID,
    callID: "external-call",
  };
  const invoke = async (name: string, args: unknown) => {
    const tool = tools.get(name);
    assert(tool, `Missing tool ${name}`);
    return (await tool.execute(args, context)).content;
  };
  if (process.argv[2] === "write") {
    const observation: ToolResultEvent = {
      ...context,
      tool: "read",
      args: {},
      text: "observed",
      metadata: {},
      appendResult: () => false,
    };
    await handlers.afterTool(observation);
    const result = await invoke("memory_remember", {
      type: "learning",
      scope: "azurite",
      content: fact,
      status: "settled",
    });
    assert.match(result, /^Remembered:/);
  } else {
    const query = "azurite deployment stale manifest cobalt queue";
    const recall = await invoke("memory_recall", { query });
    const visible = process.argv[2] === "read";
    assert.equal(recall.includes(fact), visible, recall);
    await handlers.prompt({ sessionID: identity.sessionID, text: query });
    const system: string[] = [];
    const request: ContextEvent = {
      sessionID: identity.sessionID,
      observedResults: [],
      appendSystem: (text) => system.push(text),
    };
    await handlers.context(request);
    assert.equal(system.join("\n").includes(fact), visible);
    const status = await readStatus(identity.sessionID);
    assert.equal(status?.apiVersion, "0.1.0");
    assert.equal(status?.sessionID, identity.sessionID);
    assert.equal(typeof status?.block, "string");
  }
  assert.equal(runtime.capabilities.capture.generation, false);
} finally {
  const cleanup = runtime.dispose();
  assert.equal(runtime.dispose(), cleanup);
  await cleanup;
  assert.equal(disposed, 1);
}
console.log(`External adapter ${process.argv[2]} passed`);
