import type {
  ContextEvent,
  MemoryLifecycleHost,
} from "opencode-self-improvement/host";
import { parseGenerateSampling } from "opencode-self-improvement/host";
import {
  forModel,
  mergeSampling,
  parseCaptureOptions,
} from "./capture-options.ts";
import type { PluginCtx } from "./context.ts";
import {
  observedToolResults,
  resultMeta,
  resultText,
  writePullIntoResult,
} from "./delivery.ts";
import { sessionIdentityEvent, sessionUsageEvent } from "./observations.ts";
import {
  compactDeliveries,
  containsAdmission,
  fallbackPrompt,
  injectMetadataRelevance,
  latestPrompt,
  type RelevanceDeliveries,
  setPromptRelevance,
} from "./relevance.ts";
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

/** OpenCode owns payload translation, mutable delivery surfaces and subscriptions. */
export function createOpenCodeLifecycle(
  ctx: PluginCtx,
  entries = parseCaptureOptions(ctx.options),
): MemoryLifecycleHost {
  return {
    async register(handlers) {
      const controller = new AbortController();
      const deliveredRelevance: RelevanceDeliveries = new Map();
      const pending = new Map<ContextEvent, unknown>();
      const compacting = new Map<string, number>();
      type Hook = { dispose?: () => Promise<void> | void };
      const hooks: Hook[] = [];
      let samplingHook: Hook | void;
      let samplingOff = false;
      let cleanup: Promise<void> | undefined;
      const registration = {
        dispose(capturesDone?: Promise<unknown>): Promise<void> {
          if (cleanup) return cleanup;
          controller.abort();
          // A running capture can still send its request during shutdown.
          const removeSampling = async () => {
            await Promise.allSettled([capturesDone]);
            samplingOff = true;
            await samplingHook?.dispose?.();
          };
          cleanup = (async () => {
            const results = await Promise.allSettled([
              ...hooks.reverse().map(async (hook) => hook.dispose?.()),
              removeSampling(),
            ]);
            for (const result of results)
              if (result.status === "rejected") handlers.error(result.reason);
          })();
          return cleanup;
        },
      };
      const keep = (hook: Hook | void) => {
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
          await ctx.session?.hook("context", async (raw: any) => {
            if (controller.signal.aborted) return;
            const prompt = latestPrompt(raw?.messages);
            const visible = prompt ?? fallbackPrompt(raw?.messages);
            const event: ContextEvent = {
              sessionID: string(raw?.sessionID),
              model: modelRef(raw?.model),
              observedResults: observedToolResults(raw?.messages),
              appendSystem: appendSystem(raw),
              metadataTransport: !!prompt,
              promptID: visible?.id,
              promptText: visible?.text,
            };
            // A context overlapping compaction cannot repopulate old history.
            const sid = event.sessionID;
            if (sid && compacting.has(sid)) event.replayOnly = true;
            else if (sid) {
              // A shorter snapshot can arrive after a longer one starts.
              // Prefer transcript order when the longer one contains both.
              for (const [other, messages] of pending) {
                if (
                  other.sessionID === sid &&
                  prompt &&
                  other.promptID !== prompt.id &&
                  !other.replayOnly &&
                  containsAdmission(messages, prompt.id)
                ) {
                  event.replayOnly = true;
                  break;
                }
              }
              pending.set(event, raw?.messages);
            }
            try {
              await handlers.context(event);
              if (
                pending.has(event) &&
                !event.replayOnly &&
                event.relevance !== undefined
              ) {
                // Insertion order identifies older requests still reading this
                // session. They can replay history but must not prune it.
                for (const earlier of pending.keys()) {
                  if (earlier === event) break;
                  if (earlier.sessionID === sid) earlier.replayOnly = true;
                }
              }
            } finally {
              if (!pending.delete(event)) {
                event.relevance = undefined;
                event.replayOnly = true;
              }
            }
            // render replaces the two collections on the session object.
            const saved = sid && deliveredRelevance.get(sid);
            const ledger = event.replayOnly
              ? new Map(sid && saved ? [[sid, { ...saved }]] : [])
              : deliveredRelevance;
            const delivered = injectMetadataRelevance(
              raw?.messages,
              event.relevance,
              event.sessionID,
              ledger,
              event.isRelevanceLive,
              event.resumedFromPrompt || event.freshPrompt,
            );
            if (delivered && event.relevance !== undefined)
              await event.confirmRelevance?.(event.relevance);
          }),
        );
        keep(
          await ctx.session?.hook("prompt", (raw: any) => {
            if (controller.signal.aborted) return;
            return handlers.prompt({
              sessionID: string(raw?.sessionID),
              promptID: string(raw?.messageID),
              text: string(raw?.prompt?.text) ?? "",
              setRelevance: (text) => setPromptRelevance(raw, text),
            });
          }),
        );
        keep(
          await ctx.session?.hook("compaction", async (raw: any) => {
            if (controller.signal.aborted) return;
            const append = appendSystem(raw);
            const sessionID = string(raw?.sessionID);
            compactDeliveries(deliveredRelevance, sessionID);
            if (sessionID) {
              for (const event of pending.keys())
                if (event.sessionID === sessionID) {
                  event.replayOnly = true;
                  pending.delete(event);
                }
              compacting.set(sessionID, (compacting.get(sessionID) ?? 0) + 1);
            }
            try {
              await handlers.compact({
                sessionID,
                transcript: decodeTranscript(raw?.messages),
                appendSystem: append,
              });
            } finally {
              if (sessionID) {
                const left = (compacting.get(sessionID) ?? 1) - 1;
                if (left) compacting.set(sessionID, left);
                else compacting.delete(sessionID);
              }
            }
          }),
        );
      } catch (error) {
        await registration.dispose();
        throw error;
      }
      // An older host may lack this optional hook. Keep the other hooks
      // alive and leave per-model captures bounded if registration fails.
      const parsed = parseGenerateSampling(ctx.options);
      const sampling = parsed.kind === "lock" ? parsed.sampling : undefined;
      if (sampling || entries.size) {
        let warnedSigned = false;
        try {
          samplingHook = await ctx.session?.hook(
            "http.request",
            async (raw: any) => {
              if (samplingOff) return;
              if (raw?.kind !== "generate") return;
              // Use the host ref on this request. A wire model name may be
              // an alias, and concurrent sessions can use different models.
              const vars = forModel(entries, modelRef(raw.model));
              if (!sampling && !vars) return;
              // The host hands a Fetch Request: .body is a one-shot
              // ReadableStream that cannot be mutated in place, so the
              // body is read through a clone — reading the original would
              // starve the request the host is about to send.
              if (!raw?.request?.body) return;
              const headers = new Headers(raw.request.headers);
              // Bedrock signs the serialized body before this hook runs.
              if (
                /^AWS4-(HMAC-SHA256|ECDSA-P256-SHA256)\s/i.test(
                  headers.get("authorization") ?? "",
                )
              ) {
                if (!warnedSigned) {
                  warnedSigned = true;
                  console.warn(
                    "[opencode-self-improvement] capture sampling skipped for AWS-signed requests.",
                  );
                  handlers.samplingWarning?.("signed_request");
                }
                return;
              }
              let body: unknown;
              try {
                body = await raw.request.clone().json();
              } catch {
                return; // not JSON: nothing safe to merge into
              }
              if (!body || typeof body !== "object" || Array.isArray(body))
                return;
              const patched = mergeSampling(
                body as Record<string, unknown>,
                vars,
                sampling,
                headers.has("anthropic-version") ||
                  /\/messages\/?$/.test(new URL(raw.request.url).pathname),
              );
              // Replace the request wholesale: the rebuilt copy is what
              // goes on the wire, so model-config sampling loses.
              headers.delete("content-length");
              raw.request = new Request(raw.request.url, {
                method: raw.request.method,
                headers,
                signal: raw.request.signal,
                body: JSON.stringify(patched),
              });
            },
          );
        } catch (error) {
          entries.clear();
          console.warn(
            `[opencode-self-improvement] generateOverrides/captureOptions: http.request hook registration failed, the generate sampling rewrite is off: ${error instanceof Error ? error.message : String(error)}`,
          );
          handlers.samplingWarning?.("registration_failed");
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
