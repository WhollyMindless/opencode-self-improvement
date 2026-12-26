// The release workflow publishes to npm on every push to main. A ci run on
// main is a separate run from the one that gated the pull request, so nothing
// would stop a post-merge red ci from still shipping. This test reads the
// workflow and holds the boundary that closes that gap: a gate job that waits
// for the ci run of the very commit being released, and the publish job waiting
// on it. Parsing follows ci-workflow-triggers.test.ts — read the file,
// normalize CRLF once, walk jobs by regex; the repo carries no YAML library.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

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
