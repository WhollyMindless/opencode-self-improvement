import { evidenceDir, memoryRoot } from "../core/config/paths.ts";
import { ADAPTER_API_VERSION } from "../host/api-version.ts";
import type { StatusPayload as StoredStatusPayload } from "./payload.ts";
import {
  blockedReaderFor,
  blockedRecent,
  readStatus as readStoredStatus,
  statusDir,
} from "./write.ts";

export {
  ADAPTER_API_VERSION,
  assertAdapterApiVersion,
} from "../host/api-version.ts";

export {
  type CacheHealth,
  cacheHealth,
  cacheRate,
  fmtBytes,
  fmtMs,
} from "./format.ts";
export { ledgerIsYoung } from "./metrics.ts";
export type {
  BlockedRow,
  Measured,
  SessionStats,
  StoreCounts,
} from "./payload.ts";
export {
  attributionLines,
  cacheLines,
  contextLines,
  evidenceWriteLines,
  windowLines,
} from "./report.ts";
export type StatusPayload = StoredStatusPayload & {
  apiVersion: typeof ADAPTER_API_VERSION;
};

/** An incompatible or unversioned snapshot is unavailable, never guessed at. */
export async function readStatus(
  sessionID?: string,
): Promise<StatusPayload | null> {
  const snapshot = await readStoredStatus(sessionID);
  return snapshot?.apiVersion === ADAPTER_API_VERSION
    ? (snapshot as StatusPayload)
    : null;
}

/** Same-machine locations for change notifications, not a remote transport. */
export function memoryStatusPaths() {
  return { root: memoryRoot(), status: statusDir(), evidence: evidenceDir() };
}

/** Missing ownership is global-only; the public API never defaults to admin. */
export function readBlockedWrites({
  directory,
  sessionID,
  limit = 6,
}: {
  directory?: string;
  sessionID?: string;
  limit?: number;
}) {
  return blockedRecent(limit, blockedReaderFor(directory), sessionID);
}
