import { expect, test } from "bun:test";
import { citableEvidence } from "../../src/capture/citations.ts";
import { MAX_FINDING_COMMAND_CHARS } from "../../src/capture/prompt.ts";

test("a failure is cited by its entry, its family or its command, in any case", () => {
  const { failures, failureCitations } = citableEvidence({
    failures: [{ cmd: "test", arg: "bun  test -t TSC" }, { cmd: "tsc" }],
    findings: [],
  });
  expect(failures).toEqual(["test — bun  test -t TSC", "tsc"]);
  expect([...failureCitations]).toEqual([
    "test — bun test -t tsc",
    "test",
    "bun test -t tsc",
    "tsc",
  ]);
});

test("a credential that crosses the length limit is redacted, not cut in half", () => {
  const token = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
  const pad = "x".repeat(MAX_FINDING_COMMAND_CHARS - 10);
  const { findings } = citableEvidence({
    failures: [],
    findings: [{ finding: "TypeError: x", arg: `${pad} ${token}` }],
  });
  expect(findings[0]?.command).toStartWith(pad);
  expect(findings[0]?.command).not.toContain("ghp_");
});
