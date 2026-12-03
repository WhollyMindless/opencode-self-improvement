import { afterEach, describe } from "bun:test";
import { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import { ToolCallId } from "@deepseek-ai/dsh-llm";
import Sessions, { SessionId } from "@deepseek-ai/dsh-session";
import * as Executor from "@deepseek-ai/dsh-tool-executor-native";
import SystemPrompt from "@deepseek-ai/dsh-system-prompt";
import Tools from "@deepseek-ai/dsh-tools";
import { createDshTools } from "../../src/adapters/dsh/tools.ts";
import { withTempStore } from "../harness.ts";
import { toolHostContract } from "./tool-contract.ts";

const store = withTempStore({ prefix: "osi-dsh-tool-contract-" });
const contexts: Context[] = [];
afterEach(async () => {
  await Promise.all(contexts.splice(0).map((ctx) => ctx.fiber.dispose()));
});

describe("dsh native tool contract", () => {
  toolHostContract((directory) => {
    const ctx = new Context();
    contexts.push(ctx);
    const ready = (async () => {
      await ctx.plugin(Sessions);
      await ctx.plugin(SystemPrompt);
      await ctx.plugin(Tools);
      await ctx.plugin(Executor);
    })();
    const host = createDshTools(ctx, {
      directory: () => undefined,
      identity: () => {},
      closing: () => false,
      track: (work) => work,
      unregister: [],
      captureStatus: "dsh automatic capture: DISABLED by configuration",
    });
    return {
      host: {
        directories: host.directories,
        async registerTools(register) {
          await ready;
          await host.registerTools(register);
        },
      },
      async invoke(name, args, call) {
        const id = SessionId(call.sessionID!);
        const session =
          ctx.sessions.list().find((s) => s.id === id) ??
          ctx.sessions.create(id, { meta: { cwd: directory } });
        const agent = { id, session } as Agent;
        const result = await ctx.tools.execute({
          agent,
          signal: new AbortController().signal,
          calls: [
            {
              type: "tool-call",
              id: ToolCallId(call.callID!),
              name,
              arguments: JSON.stringify(args),
            },
          ],
        });
        return {
          content: result.results[0]!.result.content.filter(
            (part) => part.type === "text",
          )
            .map((part) => part.text)
            .join("\n"),
        };
      },
    };
  }, store);
});
