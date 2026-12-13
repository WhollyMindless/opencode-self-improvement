import type { MemoryCaptureHost } from "opencode-self-improvement/host";
import type { PluginCtx } from "./context.ts";
import { captureSessionID } from "./observations.ts";
import { parseGenerateSampling } from "opencode-self-improvement/host";
import { decodeTranscript } from "./transcript.ts";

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

export function createOpenCodeCapture(ctx: PluginCtx): MemoryCaptureHost {
  const eventApi = ctx.event;
  // The route is chosen by the knob, not by feature detection, and it has
  // three arms. An explicit captureModel rides the host's generate.text
  // with that model. An omitted captureModel rides generate.text with the
  // session's resolved model — the bounded extraction request, exactly the
  // base route — UNLESS a valid generateOverrides lock is set, which pulls
  // the route onto the session's own session.generate so a session
  // http.request hook can see and rewrite the wire request; the session
  // context that ride carries is the opt-in cost of that visibility. A
  // malformed knob cannot lock, so it takes the bounded arm (core's parse
  // in configureAutoCapture has already warned and left the rewrite off).
  // generateText is defined
  // exactly when the active arm's host function exists, so the heartbeat
  // names the arm that will run and a host missing it fails closed.
  const pinned = ctx.options?.captureModel !== undefined;
  const locked = !pinned && parseGenerateSampling(ctx.options).kind === "lock";
  const generateApi = locked ? undefined : ctx.generate;
  const sessionApi = locked ? ctx.session : undefined;
  return {
    subscribedEvents: CAPTURE_EVENT_TYPES,
    capabilityLabels: {
      turnEndEvents: "event.subscribe",
      generateText: locked ? "session.generate" : "generate.text",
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
    generateText: generateApi?.text
      ? async (input) => {
          input.signal.throwIfAborted();
          const out = await generateApi.text(
            {
              model: input.model,
              prompt: input.prompt,
            },
            { signal: input.signal },
          );
          return typeof out === "string" ? out : (out?.text ?? "");
        }
      : sessionApi?.generate
        ? async (input) => {
            // The lock arm carries no model: the call inherits the session
            // model the runtime resolved for evidence, so input.model stays
            // evidence-only and never rides the wire.
            input.signal.throwIfAborted();
            const out = await sessionApi.generate?.(
              { sessionID: input.sessionID, prompt: input.prompt },
              { signal: input.signal },
            );
            return typeof out === "string" ? out : (out?.text ?? "");
          }
        : undefined,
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
