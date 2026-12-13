import type { MemoryLifecycleHost } from "opencode-self-improvement/host";
import type { PluginCtx } from "./context.ts";
import {
  observedToolResults,
  resultMeta,
  resultText,
  writePullIntoResult,
} from "./delivery.ts";
import { sessionIdentityEvent, sessionUsageEvent } from "./observations.ts";
import { decodeTranscript } from "./transcript.ts";

const string = (value: unknown) =>
  typeof value === "string" ? value : undefined;

function appendSystem(event: any): ((text: string) => void) | undefined {
  const parts = event?.system;
  return typeof parts?.push === "function"
    ? (text) => {
        parts.push({ type: "text", text });
      }
    : undefined;
}

function modelRef(model: any) {
  const providerID = string(model?.providerID)?.trim();
  const id = string(model?.id)?.trim();
  return providerID && id ? { providerID, id } : undefined;
}

// The sampling lock an explicit `generateOverrides` knob restores on the
// wire for the unset-captureModel route: only the fields the mechanism
// writes are accepted, so the knob can never carry a field that silently
// does nothing. There is deliberately NO providerID scope: capture inherits
// the session's model, and a provider filter would skip the lock for every
// provider the session does not name.
interface GenerateSampling {
  temperature?: number;
  // Wire names verbatim: the host's protocol lowering keeps only typed
  // generation settings, and the thinking knob that survives is snake_case
  // `reasoning_effort` (e.g. "none") — a camelCase or invented field name
  // would never reach the wire.
  reasoning_effort?: string;
}

/**
 * undefined = knob absent; malformed = present but the shape the mechanism
 * merges cannot be read; lock = the sampling to rewrite with. The knob is
 * `{ options: { temperature?, reasoning_effort? } }`; providerID is not part
 * of it (see the GenerateSampling comment above).
 */
function parseGenerateSampling(
  options: Record<string, unknown> | undefined,
):
  | { kind: "absent" }
  | { kind: "malformed"; message: string }
  | { kind: "lock"; sampling: GenerateSampling } {
  const raw = options?.generateOverrides;
  if (raw === undefined) return { kind: "absent" };
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    return {
      kind: "malformed",
      message: "generateOverrides is not an object",
    };
  const fields = (raw as { options?: unknown }).options;
  if (typeof fields !== "object" || fields === null || Array.isArray(fields))
    return {
      kind: "malformed",
      message: "generateOverrides.options is not an object",
    };
  const sampling: GenerateSampling = {};
  const opts = fields as {
    temperature?: unknown;
    reasoning_effort?: unknown;
  };
  if (typeof opts.temperature === "number" && Number.isFinite(opts.temperature))
    sampling.temperature = opts.temperature;
  if (typeof opts.reasoning_effort === "string")
    sampling.reasoning_effort = opts.reasoning_effort;
  return { kind: "lock", sampling };
}

/** OpenCode owns payload translation, mutable delivery surfaces and subscriptions. */
export function createOpenCodeLifecycle(ctx: PluginCtx): MemoryLifecycleHost {
  return {
    async register(handlers) {
      const controller = new AbortController();
      const hooks: Array<{ dispose?: () => Promise<void> | void }> = [];
      let cleanup: Promise<void> | undefined;
      const registration = {
        dispose(): Promise<void> {
          if (cleanup) return cleanup;
          controller.abort();
          cleanup = (async () => {
            const results = await Promise.allSettled(
              hooks.reverse().map(async (hook) => hook.dispose?.()),
            );
            for (const result of results)
              if (result.status === "rejected") handlers.error(result.reason);
          })();
          return cleanup;
        },
      };
      const keep = (hook: { dispose?: () => Promise<void> | void } | void) => {
        if (hook) hooks.push(hook);
      };
      try {
        keep(
          await ctx.tool?.hook("execute.before", (raw: any) => {
            if (controller.signal.aborted) return;
            return handlers.beforeTool({
              sessionID: string(raw?.sessionID),
              callID: string(raw?.callID ?? raw?.id),
              tool: string(raw?.tool),
            });
          }),
        );
        keep(
          await ctx.tool?.hook("execute.after", (raw: any) => {
            if (controller.signal.aborted) return;
            const result = raw?.result;
            const text = resultText(result);
            return handlers.afterTool({
              sessionID: string(raw?.sessionID),
              callID: string(raw?.callID ?? raw?.id),
              tool: string(raw?.tool),
              args: raw?.input,
              text,
              metadata: resultMeta(result),
              appendResult: (after) => writePullIntoResult(result, text, after),
            });
          }),
        );
        keep(
          await ctx.session?.hook("context", (raw: any) => {
            if (controller.signal.aborted) return;
            const append = appendSystem(raw);
            return handlers.context({
              sessionID: string(raw?.sessionID),
              model: modelRef(raw?.model),
              observedResults: observedToolResults(raw?.messages),
              appendSystem: append,
            });
          }),
        );
        keep(
          await ctx.session?.hook("prompt", (raw: any) => {
            if (controller.signal.aborted) return;
            return handlers.prompt({
              sessionID: string(raw?.sessionID),
              text: string(raw?.prompt?.text) ?? "",
            });
          }),
        );
        keep(
          await ctx.session?.hook("compaction", (raw: any) => {
            if (controller.signal.aborted) return;
            const append = appendSystem(raw);
            return handlers.compact({
              sessionID: string(raw?.sessionID),
              transcript: decodeTranscript(raw?.messages),
              appendSystem: append,
            });
          }),
        );
      } catch (error) {
        await registration.dispose();
        throw error;
      }
      // The rewrite knob is optional by construction: a registration
      // failure — a host that does not know the http.request hook name —
      // must not take plugin setup down for everyone who set it. Warn and
      // continue: capture still rides its route, just without the wire
      // rewrite, which is the knob's absence made visible. This sits after
      // the fatal block above on purpose: it joins the dispose ledger but
      // never triggers the dispose-and-rethrow.
      const parsed = parseGenerateSampling(ctx.options);
      if (parsed.kind === "malformed") {
        console.warn(
          `[opencode-self-improvement] ${parsed.message}; the generate sampling rewrite is off.`,
        );
      } else if (parsed.kind === "lock") {
        const sampling = parsed.sampling;
        try {
          keep(
            await ctx.session?.hook("http.request", async (raw: any) => {
              if (controller.signal.aborted) return;
              // The kind is the whole blast radius: only generation
              // requests are rewritten. Primary turns, titles, and
              // compactions keep their sampling — the discriminator the
              // e2e wire log has to prove before merge.
              if (raw?.kind !== "generate") return;
              // The host hands a Fetch Request: .body is a one-shot
              // ReadableStream that cannot be mutated in place, so the
              // body is read through a clone — reading the original would
              // starve the request the host is about to send.
              if (!raw?.request?.body) return;
              let body: unknown;
              try {
                body = await raw.request.clone().json();
              } catch {
                return; // not JSON: nothing safe to merge into
              }
              if (!body || typeof body !== "object" || Array.isArray(body))
                return;
              const patched = {
                ...(body as Record<string, unknown>),
                ...sampling,
              };
              // Replace the request wholesale: the rebuilt copy is what
              // goes on the wire, so model-config sampling loses.
              raw.request = new Request(raw.request.url, {
                method: raw.request.method,
                headers: raw.request.headers,
                body: JSON.stringify(patched),
              });
            }),
          );
        } catch (error) {
          console.warn(
            `[opencode-self-improvement] generateOverrides: http.request hook registration failed, the generate sampling rewrite is off: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      if (ctx.event?.subscribe) {
        const eventApi = ctx.event;
        void (async () => {
          try {
            for await (const raw of eventApi.subscribe({
              signal: controller.signal,
            })) {
              if (controller.signal.aborted) break;
              const identity = sessionIdentityEvent(raw);
              if (identity) {
                handlers.identity(identity);
                continue;
              }
              const usage = sessionUsageEvent(raw);
              if (usage) await handlers.usage(usage);
            }
          } catch (error) {
            if (!controller.signal.aborted) handlers.error(error);
          }
        })();
      }
      return registration;
    },
  };
}
