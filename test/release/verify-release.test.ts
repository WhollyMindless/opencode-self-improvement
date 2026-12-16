import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = join(import.meta.dir, "../../scripts/verify-release.mjs");

function git(cwd: string, ...args: string[]) {
  return execFileSync(
    "git",
    [
      "-c",
      "user.name=Release Test",
      "-c",
      "user.email=release@example.org",
      "-c",
      "commit.gpgSign=false",
      "-c",
      "tag.gpgSign=false",
      ...args,
    ],
    { cwd, encoding: "utf8" },
  ).trim();
}

async function checkRelease(
  setup: (origin: string, checkout: string) => void,
  versions: (attempt: number) => string[],
) {
  const root = mkdtempSync(join(tmpdir(), "verify-release-"));
  const origin = join(root, "origin");
  const checkout = join(root, "checkout");
  const hits: string[] = [];
  const registry = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      hits.push(new URL(req.url).pathname);
      return Response.json({
        versions: Object.fromEntries(versions(hits.length).map((v) => [v, {}])),
      });
    },
  });
  try {
    git(root, "init", "-q", "-b", "main", origin);
    git(origin, "commit", "-qm", "initial", "--allow-empty");
    git(root, "clone", "-q", "--no-local", origin, checkout);
    const start = git(checkout, "rev-parse", "HEAD");
    setup(origin, checkout);

    const proc = Bun.spawn(["node", script], {
      cwd: checkout,
      env: {
        ...process.env,
        GITHUB_SHA: start,
        FANOUT_NPM_REGISTRY: registry.url.href,
        FANOUT_READY_TIMEOUT_MS: "1000",
        FANOUT_READY_POLL_MS: "25",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stderr).text(),
      new Response(proc.stdout).text(),
    ]);
    return { code, stderr, hits };
  } finally {
    registry.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
}

test("a missing GITHUB_SHA fails before a release can be mistaken for a fresh bump", () => {
  const env = { ...process.env };
  delete env.GITHUB_SHA;
  const result = Bun.spawnSync(["node", script], { env });
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain("GITHUB_SHA is required");
});

test("a retry at the original SHA fails when the newer tag on main is missing from npm", async () => {
  const result = await checkRelease(
    (origin) => {
      git(origin, "tag", "v0.33.6");
      git(origin, "commit", "-qm", "bump", "--allow-empty");
      git(origin, "tag", "v0.33.7");
    },
    () => ["0.33.6"],
  );
  expect(result.code).toBe(1);
  expect(result.hits[0]).toBe("/opencode-self-improvement");
  expect(result.stderr).toContain(
    "npm view opencode-self-improvement@0.33.7 version",
  );
  expect(result.stderr).toContain("releasable commit");
});

test("waits for the highest stable version on main even after a docs commit", async () => {
  const result = await checkRelease(
    (origin) => {
      git(origin, "tag", "v0.33.9");
      git(origin, "tag", "v0.33.10");
      git(origin, "tag", "v0.34.0-beta.1");
      git(origin, "commit", "-qm", "docs: update guide", "--allow-empty");
      git(origin, "switch", "-qc", "other");
      git(origin, "commit", "-qm", "unmerged", "--allow-empty");
      git(origin, "tag", "v1.0.0");
    },
    (attempt) => (attempt === 1 ? [] : ["0.33.10"]),
  );
  expect(result.code).toBe(0);
  expect(result.hits.length).toBeGreaterThanOrEqual(2);
});

test("a fresh bump leaves the registry wait to fan-out", async () => {
  const result = await checkRelease(
    (origin, checkout) => {
      git(origin, "tag", "v0.33.7");
      git(checkout, "commit", "-qm", "new bump", "--allow-empty");
    },
    () => [],
  );
  expect(result.code).toBe(0);
  expect(result.hits).toHaveLength(0);
});

test("a repository without release tags has nothing to verify", async () => {
  const result = await checkRelease(
    () => {},
    () => [],
  );
  expect(result.code).toBe(0);
  expect(result.hits).toHaveLength(0);
});
