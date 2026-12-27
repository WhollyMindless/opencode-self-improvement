import { flattenMemoryText } from "../store/sanitize.ts";
import { redactSecrets } from "../store/secrets.ts";
import { normWs } from "./guided-rules.ts";
import type { offerEvidence } from "./policy.ts";
import {
  MAX_FINDING_CITATION_CHARS,
  MAX_FINDING_COMMAND_CHARS,
} from "./prompt.ts";

type Evidence = Pick<ReturnType<typeof offerEvidence>, "failures" | "findings">;

/**
 * What one capture prompt lists as failures and findings, and the citations a
 * reply may use for them. Both come from the same redacted text, so a row is
 * checked against exactly what the model was shown (docs/adr/0006).
 */
export function citableEvidence(evidence: Evidence) {
  // Ledger args are raw tool input, which the transcript's redaction does not
  // cover: a failing `bun test --token=sk-...` carries the credential.
  const failures = evidence.failures.map((f) =>
    redactSecrets(f.arg ? `${f.cmd} — ${f.arg}` : f.cmd),
  );
  // Redact and flatten each complete field before cutting it to length.
  const findings = evidence.findings.map(({ finding, arg }) => ({
    observation: excerpt(finding, MAX_FINDING_CITATION_CHARS),
    command: excerpt(arg ?? "", MAX_FINDING_COMMAND_CHARS),
  }));
  return {
    failures,
    findings,
    failureCitations: new Set(failures.flatMap(failureCitations)),
    findingCitations: new Set(findings.map((f) => f.observation)),
  };
}

/**
 * A failure may be cited by its whole entry, its command family or its full
 * command, never by a fragment: `tsc` must not pass when the only failure was
 * `bun test --test-name-pattern tsc`.
 */
function failureCitations(entry: string): string[] {
  const sep = entry.lastIndexOf(" — ");
  const fields =
    sep > 0 ? [entry, entry.slice(0, sep), entry.slice(sep + 3)] : [entry];
  return fields.map((field) => normWs(field).toLowerCase());
}

function excerpt(text: string, max: number): string {
  return flattenMemoryText(redactSecrets(text)).trim().slice(0, max).trimEnd();
}
