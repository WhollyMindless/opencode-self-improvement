import type { MemoryToolHost } from "opencode-self-improvement/host";
import type { PluginCtx } from "./context.ts";
import {
  isUserSession,
  sessionDirectoryFromMessages,
  sessionDirectoryFromRow,
  toolIdentity,
} from "./identity.ts";
import { decodeTranscript, withoutAttachedFiles } from "./transcript.ts";

export function createOpenCodeHost(ctx: PluginCtx): MemoryToolHost {
  return {
    directories: {
      async fromTranscript(sessionID) {
        return sessionDirectoryFromMessages(
          await ctx.session?.context?.({ sessionID }),
        );
      },
      async fromSession(sessionID) {
        return sessionDirectoryFromRow(await ctx.session?.get?.({ sessionID }));
      },
    },
    async userMessages(sessionID) {
      if (!isUserSession(await ctx.session?.get?.({ sessionID })))
        return undefined;
      return decodeTranscript(await ctx.session?.context?.({ sessionID }))
        ?.filter((message) => message.role === "user")
        .map((message) => withoutAttachedFiles(message.text));
    },
    async registerTools(register) {
      // Read APIs at call time and retain their receiver. Hosts can attach or
      // replace session APIs after setup, including on service instances.
      await ctx.tool?.transform((editor) => {
        register({
          add(tool) {
            editor.add({
              ...tool,
              options: { codemode: false },
              execute(args, context) {
                // No await before the shared tool captures caller identity.
                return tool.execute(args, toolIdentity(context));
              },
            });
          },
        });
      });
    },
  };
}
