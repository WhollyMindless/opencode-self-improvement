import { channel } from "node:diagnostics_channel";
import type { MemoryCaptureHost } from "opencode-self-improvement/host";
import { forModel, parseCaptureOptions } from "./capture-options.ts";
import type { PluginCtx } from "./context.ts";
import { captureSessionID } from "./observations.ts";
import { sessionModelFromRow } from "./identity.ts";
import { parseGenerateSampling } from "opencode-self-improvement/host";
import { decodeTranscript } from "./transcript.ts";

// Publish only the request identity at the final SDK boundary. No prompt,
// response, error or SDK arguments cross the diagnostic channel.
const dispatch = channel("opencode-self-improvement:inference:dispatch");

// ---- capture trigger vocabulary -------------------------------------
// Single source of truth for capture subscriptions. Both turn-end events were
// observed on the desktop service (test/fixtures/host-events.jsonl).
// test/identity/event-fidelity.test.ts requires every trigger to appear in both that
// recording and the installed @opencode/schema manifest: a declared event
// alone is insufficient evidence that the host emits it.
// Identity triggers have a separate observed check in that test, combining
// this recording with the 2.2.2 move extract in host-session-move.json.
export const TURN_END_EVENTS = [
  "session.execution.succeeded",
  "session.execution.interrupted",
] as const;

/** Every event type the capture subscription reacts to (fidelity-tested). */
export const CAPTURE_EVENT_TYPES: readonly string[] = [...TURN_END_EVENTS];

// `session.idle`, `session.status`, and `session.execution.failed` are declared
// but absent from that recording, so they deliberately do not trigger capture.
// Adding a trigger requires a recording; status would also need idle filtering.

/**
 * True when a host event means "this session just went quiet". The internal
 * trigger name stays "idle" (cooldown keys, `auto_capture_*` evidence lines and
 * the historical idle-vs-compaction bench all use it).
 */
export function captureTriggerFor(event: unknown): boolean {
  const type = (event as { type?: unknown } | null)?.type;
  return (
    typeof type === "string" &&
    (TURN_END_EVENTS as readonly string[]).includes(type)
  );
}

export function createOpenCodeCapture(
  ctx: PluginCtx,
  entries = parseCaptureOptions(ctx.options),
): MemoryCaptureHost {
  const eventApi = ctx.event;
  // A pinned model must travel explicitly. Session generation always inherits
  // the session model and carries its history and tools. Choose it only for
  // the lock or a match on this pass, never just because a map exists.
  const pinned = ctx.options?.captureModel !== undefined;
  const locked = !pinned && parseGenerateSampling(ctx.options).kind === "lock";
  const mixed = !locked && entries.size > 0;
  const bounded = locked ? undefined : ctx.generate;
  const session = locked || mixed ? ctx.session : undefined;
  const mayUseSessionHistory: NonNullable<
    MemoryCaptureHost["mayUseSessionHistory"]
  > = (model) => locked || !!forModel(entries, model);
  return {
    mayUseSessionHistory,
    subscribedEvents: CAPTURE_EVENT_TYPES,
    captureProfile: (model) => forModel(entries, model),
    capabilityLabels: {
      turnEndEvents: "event.subscribe",
      generateText: locked
        ? "session.generate"
        : mixed
          ? "generate.text/session.generate"
          : "generate.text",
      readTranscript: "session.context",
    },
    turnEndEvents: eventApi?.subscribe
      ? async function* (signal) {
          for await (const raw of eventApi.subscribe({ signal })) {
            if (signal.aborted) break;
            if (captureTriggerFor(raw))
              yield { sessionID: captureSessionID(raw) };
          }
        }
      : undefined,
    readTranscript: ctx.session?.context
      ? async (sessionID) =>
          decodeTranscript(await ctx.session?.context?.({ sessionID }))
      : undefined,
    generateText:
      bounded?.text || session?.generate
        ? async (input) => {
            input.signal.throwIfAborted();
            const options = { signal: input.signal };
            let out: { text?: string } | string;
            let match = mayUseSessionHistory(input.model);
            // A model switch before compaction can invalidate the context
            // snapshot. Do not opt a different model into full history.
            if (!locked && match && session?.get) {
              try {
                const row = await session.get({ sessionID: input.sessionID });
                const live = sessionModelFromRow(row);
                if (live)
                  match =
                    live.providerID === input.model.providerID &&
                    live.id === input.model.id;
              } catch {
                match = false;
              }
              input.signal.throwIfAborted();
            }
            if (match) {
              const generate = session?.generate;
              if (typeof generate !== "function")
                throw new Error(
                  "session.generate unavailable for capture sampling",
                );
              if (input.beforeSessionGenerate) {
                await input.beforeSessionGenerate();
                input.signal.throwIfAborted();
              }
              dispatch.publish(input.signal);
              out = await generate.call(
                session,
                { sessionID: input.sessionID, prompt: input.prompt },
                options,
              );
            } else {
              const text = bounded?.text;
              if (typeof text !== "function")
                throw new Error(
                  "generate.text unavailable for bounded capture",
                );
              dispatch.publish(input.signal);
              out = await text.call(
                bounded,
                { model: input.model, prompt: input.prompt },
                options,
              );
            }
            return typeof out === "string" ? out : (out?.text ?? "");
          }
        : undefined,
    defaultModelSource: "host_default",
    defaultModel: async () => {
      const api = ctx.model?.default;
      const d =
        typeof api === "function"
          ? (
              await api.call(ctx.model, {
                location: { directory: ctx.location?.directory },
              })
            ).data
          : api?.get?.();
      return d &&
        typeof d.providerID === "string" &&
        d.providerID &&
        typeof d.modelID === "string" &&
        d.modelID
        ? { providerID: d.providerID, id: d.modelID }
        : null;
    },
  };
}
