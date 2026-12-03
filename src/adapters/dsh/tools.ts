import type { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type {} from "@deepseek-ai/dsh-tools";
import type {} from "@deepseek-ai/dsh-session";
import type { MemoryToolHost } from "opencode-self-improvement/host";

export function createDshTools(
  ctx: Context,
  {
    directory,
    identity,
    closing,
    track,
    unregister,
    captureStatus,
  }: {
    directory: (id: string) => string | undefined;
    identity: (agent: Agent) => void;
    closing: () => boolean;
    track: <T>(work: Promise<T>) => Promise<T>;
    unregister: Array<() => void>;
    captureStatus: string;
  },
): MemoryToolHost {
  return {
    directories: {
      async fromSession(id) {
        // Never fall back to process.cwd() for an unidentified session.
        return (
          directory(id) ??
          ctx.sessions.list().find((session) => session.id === id)?.header.cwd
        );
      },
    },
    async registerTools(register) {
      register({
        add(tool) {
          unregister.push(
            ctx.tools.register({
              name: tool.name,
              description: tool.description,
              parameters: JSON.parse(JSON.stringify(tool.input)),
              output: {
                schema: { type: "string" },
                render: (_args, value) => [
                  { type: "text", text: String(value) },
                ],
              },
              async execute(args, exec) {
                if (closing())
                  throw new Error("Memory adapter is shutting down");
                exec.signal.throwIfAborted();
                if (!exec.agent)
                  throw new Error("Memory tools require a dsh session");
                identity(exec.agent);
                return track(
                  tool
                    .execute(args, {
                      sessionID: exec.agent.id,
                      callID: exec.callId,
                    })
                    .then((result) =>
                      tool.name === "memory_status"
                        ? `${captureStatus}\n\n${result.content}`
                        : result.content,
                    ),
                );
              },
            }),
          );
        },
      });
    },
  };
}
