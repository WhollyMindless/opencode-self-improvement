import { MAX_CONTENT_CHARS } from "../store/model/memory.ts";
import { redactSecrets } from "../store/secrets.ts";
import { chainId, recordBestEffort } from "../telemetry/record.ts";

// The scrubber can leave a field name or Bearer prefix around a marker.
// Only a real detector hit can trigger refusal. A literal marker is ordinary text.
const wrappedMarker =
  /(?:\b(?:[A-Za-z0-9_]+_)?(?:key|token|secret|password|authorization)["']?\s*[:=]\s*)?["']?(?:Bearer\s+)?\[redacted\]/gi;

/** Check explicit calls before a stale update can match a scrubbed successor. */
export function refuseCredentialOnly(content: string, sid: string) {
  if (content.length > MAX_CONTENT_CHARS) return;
  const scrubbed = redactSecrets(content);
  if (scrubbed === content) return;
  if (!/^[\s"',;]*$/.test(scrubbed.replace(wrappedMarker, ""))) return;
  return refuse(sid);
}

async function refuse(sid: string) {
  await recordBestEffort(
    "write_blocked",
    { gate: 4, reason: "credential_only", flags: "[]", chain: chainId() },
    true,
    sid,
  );
  return {
    content:
      "Nothing was saved. The content contained only credentials. Save a reference such as an environment variable name instead.",
  };
}
