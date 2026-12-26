// The release workflow publishes to npm on every push to main. A ci run on
// main is a separate run from the one that gated the pull request, so nothing
// would stop a post-merge red ci from still shipping. This test reads the
// workflow and holds the boundary that closes that gap: a gate job that waits
// for the ci run of the very commit being released, and the publish job waiting
// on it. Parsing follows ci-workflow-triggers.test.ts — read the file,
// normalize CRLF once, walk jobs by regex; the repo carries no YAML library.
// The run selection is exercised by piping fixtures through the workflow's own
// jq program: the gate job runs that binary on the runner, so the selection
// under test is the deployed one, not a restatement of it.
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const WORKFLOW = join(
  import.meta.dir,
  "..",
  "..",
  ".github",
  "workflows",
  "release.yml",
);

function readWorkflow(): string {
  return readFileSync(WORKFLOW, "utf8").replace(/\r\n?/g, "\n");
}

type Job = { name: string; lines: string[] };

/** The job walk of ci-workflow-triggers.test.ts: a two-space key opens a job,
 * a comment at that indent ends one, everything else belongs to the current
 * job. */
function jobs(text: string): Job[] {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => l.trim() === "jobs:");
  if (start === -1) throw new Error("no jobs: block in release.yml");
  const out: Job[] = [];
  let current: Job | null = null;
  for (const line of lines.slice(start + 1)) {
    const header = /^ {2}([A-Za-z0-9_-]+):[ \t]*$/.exec(line);
    if (header) {
      if (current) out.push(current);
      current = { name: header[1], lines: [] };
      continue;
    }
    if (/^ {2}#/.test(line)) {
      if (current) out.push(current);
      current = null;
      continue;
    }
    if (current) current.lines.push(line);
  }
  if (current) out.push(current);
  return out;
}

function job(jobName: string): Job {
  const found = jobs(readWorkflow()).find((j) => j.name === jobName);
  if (!found) throw new Error(`job ${jobName} is missing from release.yml`);
  return found;
}

test("release.yml has a gate job ahead of the publish job", () => {
  const names = jobs(readWorkflow()).map((j) => j.name);
  expect(names).toContain("gate");
});

test("the publish job waits for the gate", () => {
  const text = job("release").lines.join("\n");
  expect(text).toMatch(/^\s*needs:\s*\[?[^\n]*\bgate\b/m);
});

test("the gate resolves the ci run of the released commit and requires a green conclusion within a bound", () => {
  const text = job("gate").lines.join("\n");
  // Resolves the ci workflow for the commit being released, not some other run.
  expect(text).toMatch(/ci\.yml/);
  expect(text).toMatch(/GITHUB_SHA|github\.sha/);
  // Proceeds only on a success conclusion.
  expect(text).toMatch(/success/);
  // Waits on a poll, and gives up: a bound plus a sleep, so a stuck or absent
  // run fails the gate instead of hanging the release forever.
  expect(text).toMatch(/sleep/);
  expect(text).toMatch(/deadline|timeout/i);
});

test("the gate names the repository for gh and surfaces command failures", () => {
  const text = job("gate").lines.join("\n");
  // The job carries no checkout, so gh has no workspace git remote to infer
  // the repository from: the env must name it, or every gh call fails.
  expect(text).toMatch(/GH_REPO:\s*\$\{\{\s*github\.repository\s*\}\}/);
  // A gh failure fails the step with its error visible: stderr sent to
  // /dev/null and failures folded to an empty list read as "no run yet",
  // which spends the whole wait bound before blaming the absence on ci.
  expect(text).toMatch(/set -euo pipefail/);
  expect(text).not.toMatch(/2>\s*\/dev\/null/);
  expect(text).not.toMatch(/\|\|\s*echo\b/);
});

/** Runs the gate's jq selection program over a fixture, the way the workflow
 * pipes `gh run list` JSON into it. jq is the same binary the gate job runs
 * on the runner, so the tested selection is the deployed one. */
function selectRun(
  program: string,
  runs: unknown[],
  sha: string,
): Record<string, unknown> | null {
  const dir = mkdtempSync(join(tmpdir(), "release-gate-fixture-"));
  try {
    const file = join(dir, "runs.json");
    writeFileSync(file, JSON.stringify(runs));
    const p = Bun.spawnSync(["jq", "-c", "--arg", "sha", sha, program, file], {
      stdout: "pipe",
      stderr: "pipe",
    });
    if (p.exitCode !== 0)
      throw new Error(`jq failed: ${p.stderr.toString().trim()}`);
    const out = p.stdout.toString().trim();
    return out === "" ? null : (JSON.parse(out) as Record<string, unknown>);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the gate selects the main push run, not any same-sha run", () => {
  const text = job("gate").lines.join("\n");
  const flat = text.replace(/\s+/g, " ");
  // The selection needs the event and branch fields from gh.
  expect(flat).toMatch(/--json\b[^)]*\bevent\b/);
  expect(flat).toMatch(/--json\b[^)]*\bheadBranch\b/);
  // The program under test is extracted from the workflow itself, so this
  // fixture exercises the deployed filter, not a copy of it.
  const program = /jq -c --arg sha "\$sha" '([^']+)'/.exec(text)?.[1];
  if (!program) throw new Error("no jq selection program in the gate script");
  const sha = "0123456789abcdef0123456789abcdef01234567";
  const run = (over: Record<string, unknown>) => ({
    databaseId: 0,
    headSha: sha,
    status: "completed",
    conclusion: "success",
    event: "push",
    headBranch: "main",
    ...over,
  });

  // A green dispatch run listed before the red push run of the same sha: the
  // gate must stand on the push run and block, not on the dispatch green.
  const mixed = [
    run({ databaseId: 41, event: "workflow_dispatch" }),
    run({ databaseId: 40, conclusion: "failure" }),
    run({
      databaseId: 39,
      status: "in_progress",
      conclusion: null,
      event: "pull_request",
      headBranch: "fix/x",
    }),
    run({ databaseId: 38, headSha: "f".repeat(40) }),
  ];
  expect(selectRun(program, mixed, sha)?.databaseId).toBe(40);

  // Only non-push runs of the sha: nothing to publish on, the gate waits.
  const dispatchOnly = [
    run({ databaseId: 51, event: "workflow_dispatch" }),
    run({ databaseId: 50, event: "pull_request", headBranch: "fix/y" }),
  ];
  expect(selectRun(program, dispatchOnly, sha)).toBeNull();

  // The happy path: a single green push run is selected.
  expect(selectRun(program, [run({ databaseId: 60 })], sha)?.databaseId).toBe(
    60,
  );
});
