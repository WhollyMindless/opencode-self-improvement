import { deletionsFile } from "../../core/config/paths.ts";
import { CODE_CHECKED_TAG } from "../../core/tags.ts";
import { formatLine } from "../../core/logfmt/format.ts";
import { appendLog } from "../../core/logfmt/publish.ts";
import type { Memory } from "../model/memory.ts";
import { containsSecret, redactSecrets } from "../secrets.ts";

export interface DeletedMemory {
  memory: Memory;
  reason: string;
}

// Only the store can supply restore metadata. Keep the verbatim user
// utterance out of the audit log and omit sensitive values, never substitute
// a redaction marker that could be mistaken for a claim or a path.
export function deletionFields(memory: Memory) {
  // After restore the certificate must earn this marker again at render time.
  const tags = memory.verify
    ? memory.tags?.filter((tag) => tag !== CODE_CHECKED_TAG)
    : memory.tags;
  return {
    type: memory.type,
    scope: memory.scope,
    content: memory.content,
    repo: memory.repo,
    repoPath: memory.repoPath,
    tags: tags?.length ? tags.join(",") : undefined,
    kw: memory.kw?.length ? memory.kw.join(",") : undefined,
    files: memory.files?.length ? memory.files.join(",") : undefined,
    issue: memory.issue,
    status: memory.status,
    verify:
      memory.verify && !containsSecret(memory.verify)
        ? memory.verify
        : undefined,
    ref: memory.ref && !containsSecret(memory.ref) ? memory.ref : undefined,
    claim:
      memory.claim && !containsSecret(memory.claim) ? memory.claim : undefined,
    klass: memory.klass,
  } satisfies Record<
    Exclude<
      keyof Memory,
      "original" | "ts" | "index" | "file" | "superseded_by" | "reason"
    >,
    unknown
  >;
}

export async function logDeletion(
  memory: Memory,
  reason: string,
): Promise<void> {
  await appendLog(
    deletionsFile(),
    formatLine({
      ts: new Date().toISOString(),
      action: "deleted",
      original_ts: memory.ts,
      ...deletionFields(memory),
      reason: redactSecrets(reason),
    }),
  );
}
