import { evidenceDir, memoryRoot } from "../core/config/paths.ts";
import { blockedReaderFor, blockedRecent, statusDir } from "./write.ts";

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
  StatusPayload,
  StoreCounts,
} from "./payload.ts";
export {
  attributionLines,
  cacheLines,
  contextLines,
  evidenceWriteLines,
  windowLines,
} from "./report.ts";
export { readStatus } from "./write.ts";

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
