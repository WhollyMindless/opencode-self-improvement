#!/usr/bin/env node
// Publisher for the engine event bus (plan of record:
// ocsi-adapter-extraction-plan.md, phase 6). SNS/SQS style: this is the
// publisher; each adapter repo's .github/workflows/fanout-receiver.yml is
// the subscriber.
//
// npm can list a release before its tarball is available. Wait for both
// before asking the adapters to install it.
//
// The publisher does not wait on receiver acks: receiver health is the
// subscriber's concern — a failing receiver workflow emails the owner, and
// each receiver records its own bump outcomes as issues in its repo. Only
// the publisher's own work not landing — a dispatch failure, or an engine
// version the registry never confirms — exits non-zero.
//
// It POSTs a `repository_dispatch` (event type `ocsi-engine-event`) to every
// adapter repo.
//
// Auth: uses $GH_TOKEN when set (CI — the workflow mints a short-lived
// ocsi-triager installation token with Contents:write), otherwise the local
// `gh auth` login. GITHUB_TOKEN cannot dispatch across repos, so the fan-out
// needs its own credential with dispatch rights on ocsi-dsh, ocsi-pi, and
// ocsi-oh-my-pi.
//
// Usage:
//   node scripts/fanout-publish.mjs [--note "..."] [--engine-version X]
//   FANOUT_NOTE / FANOUT_ENGINE_VERSION / FANOUT_NPM_REGISTRY /
//   FANOUT_READY_TIMEOUT_MS / FANOUT_READY_POLL_MS env vars are also honored.
//   Registry mirrors must serve tarballs directly on the same origin.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const REPOS = [
  "abogartz/ocsi-dsh",
  "abogartz/ocsi-pi",
  "abogartz/ocsi-oh-my-pi",
];
const EVENT_TYPE = "ocsi-engine-event";

const pkgJson = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
);
const PACKAGE_NAME = pkgJson.name;

// An override that is not a positive finite number would poison the wait
// loop (NaN deadlines never expire), so a bad value falls back with a note
// instead of hanging the publisher.
function envMs(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    console.error(`${name}="${raw}" is not a positive number — using ${fallback}`);
    return fallback;
  }
  return n;
}

const NPM_REGISTRY =
  process.env.FANOUT_NPM_REGISTRY ?? "https://registry.npmjs.org";
const READY_POLL_MS = envMs("FANOUT_READY_POLL_MS", 10_000);

function arg(name, fromEnv, fallback) {
  const i = process.argv.indexOf(name);
  if (i !== -1 && process.argv[i + 1]) return process.argv[i + 1];
  if (fromEnv) return fromEnv;
  return fallback;
}

const note = arg("--note", process.env.FANOUT_NOTE, "manual fan-out");
const engineVersion = arg(
  "--engine-version",
  process.env.FANOUT_ENGINE_VERSION,
  pkgJson.version,
);

// npm resolves versions from the package document, then downloads dist.tarball.
// The version endpoint can be ahead of both.
async function checkPublication(url, version, signal, requireTarball) {
  const res = await fetch(url, { signal });
  if (res.status !== 200) {
    await res.body?.cancel();
    return `packument HTTP ${res.status}`;
  }
  const packument = await res.json();
  const entry = packument?.versions?.[version];
  if (!entry) return "version not on the npm registry";
  if (!requireTarball) return null;

  const tarball = entry.dist?.tarball;
  if (typeof tarball !== "string" || !tarball) return "missing dist.tarball";
  // Registry metadata must not direct the CI runner to another host.
  const target = new URL(tarball);
  if (target.origin !== url.origin) return "unexpected tarball origin";
  const archive = await fetch(target, { signal, redirect: "error" });
  if (archive.status !== 200) {
    await archive.body?.cancel();
    return `tarball HTTP ${archive.status}`;
  }
  let bytes = 0;
  for await (const chunk of archive.body) bytes += chunk.byteLength;
  return bytes > 0 ? null : "empty tarball";
}

export async function waitForPublished(packageName, version, options = {}) {
  const registry = options.registry ?? NPM_REGISTRY;
  const pollMs = options.pollMs ?? READY_POLL_MS;
  // npm can cache a tarball 404 for five minutes. Allow one such window
  // beyond the metadata wait when the caller needs a download.
  const timeoutMs =
    options.timeoutMs ??
    envMs("FANOUT_READY_TIMEOUT_MS", options.requireTarball ? 900_000 : 600_000);
  const attemptMs = options.attemptMs ?? 30_000;
  const url = new URL(`${registry.replace(/\/+$/, "")}/${packageName}`);
  const deadline = Date.now() + timeoutMs;
  let attempt = 0;
  let reason = "registry unavailable";
  while (Date.now() < deadline) {
    const signal = AbortSignal.timeout(
      Math.max(1, Math.ceil(Math.min(attemptMs, deadline - Date.now()))),
    );
    attempt += 1;
    try {
      reason = await checkPublication(
        url,
        version,
        signal,
        options.requireTarball,
      );
    } catch {
      reason = "request failed";
    }
    if (signal.aborted) reason = "request timed out";
    if (reason === null) {
      const ready = options.requireTarball
        ? "tarball downloaded"
        : "version listed";
      console.log(`engine ${version} ready (${ready}, attempt ${attempt})`);
      return;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const delay = Math.min(pollMs, remaining);
    console.log(
      `engine ${version} not ready (${reason}, attempt ${attempt}); retrying in ${Math.round(delay)}ms`,
    );
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
  throw new Error(
    `engine ${version} not ready after ${attempt} attempt(s) and ${timeoutMs}ms (${reason})`,
  );
}

function gh(args, stdin) {
  return execFileSync("gh", args, {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    ...(stdin === undefined ? {} : { input: stdin }),
  });
}

function dispatch(repo) {
  const body = JSON.stringify({
    event_type: EVENT_TYPE,
    client_payload: {
      source: "opencode-self-improvement",
      note,
      engine_version: engineVersion,
    },
  });
  gh(["api", `repos/${repo}/dispatches`, "-X", "POST", "--input", "-"], body);
}

async function main() {
  try {
    await waitForPublished(PACKAGE_NAME, engineVersion, { requireTarball: true });
  } catch (err) {
    console.error(err.message);
    console.error(
      "no fan-out dispatched — could not confirm the engine download",
    );
    // Let Node finish closing the registry request. Forcing exit here can
    // trip a libuv assertion on Windows. Never fall through to dispatch.
    process.exitCode = 1;
    return;
  }
  const failures = [];
  for (const repo of REPOS) {
    try {
      dispatch(repo);
      console.log(
        `dispatched ${EVENT_TYPE} to ${repo} (engine ${engineVersion})`,
      );
    } catch (err) {
      failures.push(repo);
      console.error(`FAIL ${repo}: ${err.message}`);
    }
  }
  if (failures.length > 0) {
    console.error(
      `fan-out incomplete — dispatch failed for: ${failures.join(", ")}`,
    );
    process.exit(1);
  }
  console.log(
    `fan-out complete — ${REPOS.length} events dispatched, not waiting on receivers`,
  );
}

// The script is a CLI, but the test suite imports waitForPublished from it;
// only run the fan-out when this file is the entry point.
const isMain =
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) main();
