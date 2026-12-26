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
    /^[a-zA-Z0-9._-]{1,64}\/[a-zA-Z0-9._:/@+~-]{1,128}$/.test(value) &&
    !/(?:^|\/)\.{1,2}(?:\/|$)|[:/~]\/|\/$/.test(value) &&
    // Accept scoped names and known version or region suffixes.
    !/[^/]@(?!(?:[0-9]+|default|eu|us|apac)$)/i.test(value) &&
    !/(?:glpat-|gsk_|hf_|[sr]k_(?:live|test)_|sk-|github_pat_|gh[pousr]_)[a-z0-9_-]{16,}|[a-z0-9]{32,}/i.test(
      value,
    ) &&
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
    // Both routes dispatch once. A second dispatch without an intervening
    // verdict would leave the previous attempt unknown.
    attempt = { id: randomUUID(), started: Date.now() };
    write("started");
  };
  dispatch.subscribe(start);
  return (completed: boolean, reason?: unknown) => {
    dispatch.unsubscribe(start);
    // A later abort can change signal.reason after the SDK already rejected.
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
