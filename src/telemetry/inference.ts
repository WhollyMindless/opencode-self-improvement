import { randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { CaptureRequestError } from "../capture/request.ts";
import { containsSecret } from "../store/secrets.ts";
import { type EvidenceContext, recordSyncBestEffort } from "./record.ts";

// Optional SDK diagnostic. The capture port can reject before it gets this far.
// Match by object identity, never the ambient session or a mutable model lookup.
const dispatch = channel("opencode-self-improvement:inference:dispatch");

export function selectedModel(value: unknown): string {
  return typeof value === "string" &&
    /^[a-zA-Z0-9._-]{1,64}\/[a-zA-Z0-9._:/-]{1,128}$/.test(value) &&
    !value.includes("://") &&
    !containsSecret(value)
    ? value
    : "unknown";
}

export function observeInference(
  signal: AbortSignal,
  trigger: "idle" | "compaction" | "turn",
  model: string | undefined,
  context: EvidenceContext,
) {
  let attempt: { id: string; started: number } | undefined;
  const write = (outcome: string) => {
    if (!attempt) return;
    recordSyncBestEffort(
      "inference",
      {
        attempt: attempt.id,
        started: attempt.started,
        trigger,
        selected: selectedModel(model),
        outcome,
      },
      false,
      context.sid,
      context,
    );
  };
  const start = (token: unknown) => {
    if (token !== signal || signal.aborted) return;
    attempt = { id: randomUUID(), started: Date.now() };
    write("started");
  };
  dispatch.subscribe(start);
  return (completed: boolean) => {
    dispatch.unsubscribe(start);
    const reason = signal.reason;
    write(
      completed
        ? "completed"
        : reason instanceof CaptureRequestError
          ? reason.reason === "request_timeout"
            ? "timed_out"
            : "cancelled"
          : "failed",
    );
    return attempt?.id;
  };
}
