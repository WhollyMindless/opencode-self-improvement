// A second, independent host implementation using only the public engine API.
// Run in its own process: no dsh state or other adapter implementation is reused.
import assert from "node:assert/strict";
import { join } from "node:path";
import { setupMemory } from "opencode-self-improvement/host";
import type {
  MemoryHost,
  MemoryTool,
  LifecycleHandlers,
} from "opencode-self-improvement/host";

const root = process.env.DSH_ADAPTER_TEST_ROOT!;
assert.ok(root);
const project = join(root, "project");
const foreign = join(root, "foreign");
const tools = new Map<string, MemoryTool>();
let handlers: LifecycleHandlers;
const host: MemoryHost = {
  apiVersion: "0.1.0",
  harness: "external-reference-test",
  capabilities: {
    tools: true,
    identityEvents: true,
    toolEvents: true,
    promptEvents: false,
    usageReceipts: false,
    context: {
      system: false,
      toolResults: false,
      observedToolResults: false,
      promptDependentCache: "unknown",
    },
    compaction: "unavailable",
    shutdown: { cooperative: "best-effort", forcedExit: "no-cleanup" },
  },
  tools: {
    directories: {
      async fromSession(id) {
        return id === "owner" ? project : foreign;
      },
    },
    async registerTools(register) {
      register({
        add(tool) {
          tools.set(tool.name, tool);
        },
      });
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
const runtime = await setupMemory(host, {
  directory: project,
  options: { autoCapture: false },
});
try {
  handlers!.identity({ sessionID: "owner", directory: project });
  handlers!.identity({ sessionID: "foreign", directory: foreign });
  const invoke = (name: string, args: unknown, sessionID = "owner") =>
    tools.get(name)!.execute(args, { sessionID });
  const fact =
    "When azurite deployment reports a stale manifest: rebuild the project manifest using the cobalt queue before retrying the release.";
  assert.ok(
    (
      await invoke("memory_recall", { query: "azurite cobalt deployment" })
    ).content.includes(fact),
  );
  assert.ok(
    !(
      await invoke(
        "memory_recall",
        { query: "azurite cobalt deployment" },
        "foreign",
      )
    ).content.includes(fact),
  );
  await handlers!.beforeTool({
    sessionID: "owner",
    callID: "read-1",
    tool: "read",
  });
  await handlers!.afterTool({
    sessionID: "owner",
    callID: "read-1",
    tool: "read",
    args: {},
    text: "Verified report conventions",
    metadata: {},
    appendResult: () => false,
  });
  const result = await invoke("memory_remember", {
    type: "preference",
    scope: "reporting",
    status: "settled",
    global: true,
    content:
      "When preparing operator reports, use Celsius for all temperature values.",
  });
  assert.match(result.content, /^Remembered:/);
} finally {
  await runtime.dispose();
}
