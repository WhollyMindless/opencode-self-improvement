import type {
  CaptureMessage,
  CaptureTranscript,
} from "opencode-self-improvement/host";

function roleOf(
  m: Record<string, unknown>,
  info: Record<string, unknown> | undefined,
): "user" | "assistant" | undefined {
  for (const v of [info?.role, m.role, m.type])
    if (v === "user" || v === "assistant") return v;
  return undefined;
}

function timestampOf(m: Record<string, any>): number | undefined {
  const at =
    m.time?.updated ??
    m.time?.completed ??
    m.time?.created ??
    m.createdAt ??
    m.created ??
    m.timestamp;
  const ms =
    typeof at === "number"
      ? at
      : typeof at === "string"
        ? Date.parse(at)
        : Number.NaN;
  return Number.isFinite(ms) ? ms : undefined;
}

/**
 * `opencode run --file` appends each file to the user's message inside
 * `<file name="…">` tags. Cut through the last closing tag: a file can contain
 * one of its own.
 */
export function withoutAttachedFiles(text: string): string {
  return text.replace(/<file name=[\s\S]*<\/file>/, "");
}

/** Decode recorded and legacy OpenCode shapes without collapsing cursor positions. */
export function decodeTranscript(raw: unknown): CaptureTranscript | undefined {
  if (!Array.isArray(raw)) return undefined;
  let seenCheckpoint = false;
  let afterCheckpoint = false;
  let renderedCheckpoint = false;
  return Array.from(raw, (msg): CaptureMessage => {
    if (!msg || typeof msg !== "object") return { text: "" };
    const m = msg as Record<string, unknown>;
    const info =
      m.info && typeof m.info === "object"
        ? (m.info as Record<string, unknown>)
        : undefined;
    if (m.type === "compaction") {
      seenCheckpoint = true;
      afterCheckpoint = true;
      // OpenCode can restore verbatim text or replay a provider window
      // outside the public transcript. Treat both SDK layouts as opaque.
      const meta = m.metadata as
        | { keepID?: unknown; recent?: unknown }
        | undefined;
      return meta?.keepID ||
        meta?.recent ||
        (typeof m.summary === "string" &&
          /\[session-only\]/i.test(m.summary)) ||
        m.recent ||
        m.providerContext != null ||
        m.native != null
        ? { text: "", hiddenHistory: true }
        : { text: "" };
    }
    // Session generation can replay delayed shell output as user text
    // even after compaction removed the request that started the job.
    if (m.type === "synthetic" || m.synthetic === true)
      return seenCheckpoint || renderedCheckpoint
        ? { text: "", hiddenHistory: true }
        : { text: "" };
    const role = roleOf(m, info);
    let text = "";
    let hadPrivatePart = false;
    let hadSyntheticPart = false;
    // V1 carried parts under `parts`; 2.2.5 carries them under `content`.
    const partList = Array.isArray(m.parts)
      ? m.parts
      : Array.isArray(m.content)
        ? m.content
        : null;
    if (partList) {
      const parts = partList
        .map((p) => {
          if (!p || typeof p !== "object") return undefined;
          const part = p as Record<string, unknown>;
          const partType =
            typeof part.type === "string" ? part.type.toLowerCase() : "";
          // Legacy OpenCode messages mix generated context and typed
          // text in a single user row. Never restore the combined fallback.
          if (part.synthetic === true || partType === "synthetic") {
            hadSyntheticPart = true;
            return undefined;
          }
          if (partType === "reasoning" || partType === "thinking") {
            hadPrivatePart = true;
            return undefined;
          }
          return part.text;
        })
        .filter((t): t is string => typeof t === "string" && t.length > 0);
      // OpenCode renders skills before the typed prompt and files after it.
      // Preserve a marked part on its own so the prefix survives flattening
      // and the surrounding host text cannot become a temporary fact.
      const marked =
        role === "user"
          ? parts.find((part) => /^\s*\[session-only\](?=\s|$)/i.test(part))
          : undefined;
      text = marked ?? parts.join(" ");
    }
    if (!text && !hadPrivatePart && !hadSyntheticPart) {
      for (const k of ["text", "content"]) {
        if (typeof m[k] === "string") {
          text = m[k] as string;
          break;
        }
      }
    }

    // In a later compaction hook the host projects its checkpoint as
    // a user message. Neither the summary nor the kept turns are a new
    // request, even if they contain verbatim user instructions.
    if (role === "user" && /^\s*<conversation-checkpoint>/.test(text)) {
      renderedCheckpoint = true;
      return { text: "", hiddenHistory: true };
    }
    // A reply spanning compaction may belong to a marked request that
    // is now absent. Keep its cursor slot but never mine its text.
    // In a rendered transcript, synthetic notices also have role "user".
    // Only the structured route can reliably end the reply guard.
    if ((renderedCheckpoint || afterCheckpoint) && role === "assistant")
      return { text: "", hiddenHistory: true };
    if (role === "user" && text.trim()) afterCheckpoint = false;
    const timestamp = timestampOf(m);
    return {
      ...(hadSyntheticPart && (seenCheckpoint || renderedCheckpoint)
        ? { hiddenHistory: true }
        : {}),
      ...(role ? { role } : {}),
      text: role ? text.trim() : "",
      ...(timestamp !== undefined ? { timestamp } : {}),
    };
  });
}
