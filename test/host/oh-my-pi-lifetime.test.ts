import { expect, spyOn, test } from "bun:test";
import { ohMyPiCaptureLifetime } from "../../src/adapters/oh-my-pi/lifetime.ts";
import { createOhMyPiMemory } from "../../src/adapters/oh-my-pi/extension.ts";
import type {
  OmpAPI,
  OmpContext,
  OmpTool,
} from "../../src/adapters/oh-my-pi/context.ts";
import { withTempStore } from "../helpers/temp-store.ts";
import { readEvidenceLog } from "../helpers/logfmt.ts";

const store = withTempStore({ prefix: "osi-omp-lifetime-" });
const fact =
  "When the azurite deployment reports a stale manifest, rebuild the project manifest using the cobalt queue before retrying the release.";

function sdk(declared: unknown, observed: number | undefined) {
  return {
    SESSION_SHUTDOWN_HANDLER_TIMEOUT_MS: declared,
    ExtensionRunner: class {
      emitError = (_error: { error: string }) => {};
      async emit() {
        if (observed !== undefined)
          this.emitError({ error: `handler timed out after ${observed}ms` });
      }
    },
  };
}

test("the installed dispatcher's verified grant survives a host retune", async () => {
  const lifetime = await ohMyPiCaptureLifetime(sdk(2500, 2500));
  expect(lifetime.shutdownGrantMs).toBe(2500);
  expect(await lifetime.verify()).toEqual({ shutdownGrantMs: 2500 });
});

for (const [name, installed] of [
  ["missing export", sdk(undefined, 2000)],
  ["changed dispatcher", sdk(2000, 50)],
  ["unobservable timeout", sdk(2000, undefined)],
] as const) {
  test(`${name} cannot authorize capture`, async () => {
    await expect(ohMyPiCaptureLifetime(installed)).rejects.toThrow();
  });
}

for (const failure of ["mismatched grant", "probe failure"] as const) {
  test(`${failure} keeps tools, commands, recall and injection without capture`, async () => {
    const opaque = "opaque-synthetic-sensitive-value-721a90";
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const handlers = new Map<string, (event: any, ctx: OmpContext) => any>();
    const tools = new Map<string, OmpTool>();
    const commands = new Map<string, any>();
    const messages: string[] = [];
    const api: OmpAPI = {
      on: (name, handler) => {
        handlers.set(name, handler);
      },
      registerTool: (tool) => {
        tools.set(tool.name, tool);
      },
      registerCommand: (name, command) => {
        commands.set(name, command);
      },
      sendMessage: (message) => {
        messages.push(message.content);
      },
    };
    let bindings = 0;
    const ctx: OmpContext = {
      cwd: store.root,
      sessionManager: { getSessionId: () => "degraded" },
      get model(): OmpContext["model"] {
        bindings++;
        throw new Error("capture must stay disabled");
      },
    };
    try {
      await createOhMyPiMemory({
        captureLifetime: {
          shutdownGrantMs: 2000,
          async verify() {
            if (failure === "probe failure") throw new Error(opaque);
            return { shutdownGrantMs: 50 };
          },
        },
        // The shadow config: captureOnCompact on plus a failed verification
        // must report the plugin's own cause, not "switch_mismatch" — a
        // cause folded after that test fails here.
        options: { captureOnCompact: true },
      })(api);
      expect(tools.size).toBe(14);
      expect([...commands.keys()]).toEqual(["repo-init", "memory-report"]);
      await handlers.get("tool_result")!(
        {
          toolName: "read",
          toolCallId: "read",
          input: {},
          content: [{ type: "text", text: fact }],
          isError: false,
        },
        ctx,
      );
      const invoke = async (name: string, args: unknown) =>
        (
          await tools
            .get(name)!
            .execute("call", args, undefined, undefined, ctx)
        ).content
          .map((part) => part.text)
          .join("\n");
      expect(
        await invoke("memory_remember", {
          type: "learning",
          scope: "azurite",
          content: fact,
          status: "settled",
        }),
      ).toStartWith("Remembered:");
      expect(
        await invoke("memory_recall", {
          query: "azurite deployment stale manifest",
        }),
      ).toInclude(fact);
      const prompt = await handlers.get("before_agent_start")!(
        {
          reason: "prompt",
          prompt: "azurite deployment stale manifest",
          systemPrompt: [],
        },
        ctx,
      );
      expect(prompt.systemPrompt.join("\n")).toInclude(fact);
      await commands.get("memory-report").handler("", ctx);
      expect(messages.join("\n")).not.toBe("");
      await handlers.get("agent_end")!({ messages: [] }, ctx);
      expect(handlers.has("session_before_compact")).toBe(false);
      expect(bindings).toBe(0);
      const evidence = readEvidenceLog();
      expect(
        evidence.find((line) => line.ev === "auto_capture_disabled"),
      ).toMatchObject({
        reason: "unverified_host_lifetime",
        harness: "oh-my-pi",
      });
      // The heartbeat is the channel the status report reads for configured
      // state: it must name the plugin's own cause, not read off as the
      // user's switch or a switch mismatch.
      expect(evidence.find((line) => line.ev === "plugin_load")?.capture).toBe(
        "unverified_host_lifetime",
      );
      expect(evidence.some((line) => line.ev === "auto_capture_start")).toBe(
        false,
      );
      expect(JSON.stringify(evidence)).not.toInclude(opaque);
      expect(JSON.stringify(warn.mock.calls)).not.toInclude(opaque);
      expect(JSON.stringify(warn.mock.calls)).toInclude(
        "auto-capture disabled",
      );
    } finally {
      await handlers.get("session_shutdown")?.({}, ctx);
      warn.mockRestore();
    }
  });
}
