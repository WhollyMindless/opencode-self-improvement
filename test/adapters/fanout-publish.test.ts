// The fan-out publisher's dispatch asserts "engine X is published and ready"
// to every adapter repo. If X is not on the npm registry when the dispatch
// goes out, the assertion is false and each receiver races a version that
// does not exist yet. These tests pin the contract: nothing is dispatched
// until the registry resolves the version, and a version that never lands
// exits non-zero without dispatching — a publish-pipeline failure, not a
// fan-out.
//
// npm resolves the version from the packument before fetching its tarball.
// Either can lag behind the version endpoint.
//
// The end-to-end legs fake `gh` on PATH, which is POSIX-only on purpose: the
// publisher spawns `gh` via execFileSync, and Windows refuses to spawn .cmd
// shims with an argv array (Bun >= 1.4 throws EINVAL, like Node's
// CVE-2024-27980 guard), so no fake gh can execute there. The publisher
// itself only ever runs on ubuntu-latest; the wait logic gets cross-platform
// coverage from the unit legs below.
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO_ROOT = join(import.meta.dir, "..", "..");
const SCRIPT = join(REPO_ROOT, "scripts", "fanout-publish.mjs");
const PKG = JSON.parse(
  readFileSync(join(REPO_ROOT, "package.json"), "utf8"),
) as {
  name: string;
};

// Loaded through a file URL: the script is a plain .mjs CLI with no type
// declarations, and the unit legs must also load against an unfixed script
// (where waitForPublished does not exist yet) instead of failing resolution.
const mod = (await import(
  new URL("../../scripts/fanout-publish.mjs", import.meta.url).href
)) as {
  waitForPublished?: (
    name: string,
    version: string,
    opts?: {
      registry?: string;
      pollMs?: number;
      timeoutMs?: number;
      requireTarball?: boolean;
      attemptMs?: number;
    },
  ) => Promise<void>;
};

type Registry = {
  url: string;
  hits: string[];
  downloads: number[];
  server: ReturnType<typeof Bun.serve>;
};

// One plan entry per request: `status` is the HTTP status, `hasVersion`
// whether the packument's versions map carries 9.9.9. A bare number keeps
// meaning {status, hasVersion: status === 200} for the simple legs.
type PlanEntry = { status: number; hasVersion: boolean } | number;

// Metadata and tarball responses advance independently. The final status repeats.
function startRegistry(
  plan: PlanEntry[],
  tarballs: (number | (() => Response))[] = [200],
  tarballUrl?: string,
): Registry {
  const entries = plan.map((entry) =>
    typeof entry === "number"
      ? { status: entry, hasVersion: entry === 200 }
      : entry,
  );
  const hits: string[] = [];
  const downloads: number[] = [];
  let i = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const { pathname, origin } = new URL(req.url);
      if (pathname === "/dist/release.tgz") {
        if (req.method !== "GET") return new Response(null, { status: 405 });
        const next =
          tarballs[Math.min(downloads.length, tarballs.length - 1)] ?? 404;
        const response =
          typeof next === "number"
            ? new Response("mock tarball", { status: next })
            : next();
        downloads.push(response.status);
        return response;
      }
      const entry = entries[Math.min(i, entries.length - 1)] ?? {
        status: 404,
        hasVersion: false,
      };
      i += 1;
      hits.push(`HTTP ${entry.status}`);
      if (entry.status !== 200) {
        return new Response(`mock: HTTP ${entry.status}`, {
          status: entry.status,
        });
      }
      if (pathname === `/${PKG.name}`) {
        const dist = tarballs.length
          ? { tarball: tarballUrl ?? `${origin}/dist/release.tgz` }
          : {};
        return Response.json({
          name: PKG.name,
          versions: entry.hasVersion
            ? { "9.9.9": { version: "9.9.9", dist } }
            : {},
        });
      }
      return Response.json({ name: PKG.name, version: "9.9.9" });
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, hits, downloads, server };
}

describe("waitForPublished", () => {
  const registries: Registry[] = [];
  afterAll(() => {
    for (const r of registries) r.server.stop();
  });

  test("returns after one packument and one successful download", async () => {
    const reg = startRegistry([{ status: 200, hasVersion: true }]);
    registries.push(reg);
    await mod.waitForPublished?.(PKG.name, "9.9.9", {
      requireTarball: true,
      registry: reg.url,
      pollMs: 50,
      timeoutMs: 5_000,
    });
    expect(reg.hits).toHaveLength(1);
    expect(reg.downloads).toEqual([200]);
  });

  test("a listed version waits for its tarball to become downloadable", async () => {
    const reg = startRegistry([200], [404, 200]);
    registries.push(reg);
    await mod.waitForPublished?.(PKG.name, "9.9.9", {
      requireTarball: true,
      registry: reg.url,
      pollMs: 20,
      timeoutMs: 5_000,
    });
    expect(reg.downloads).toEqual([404, 200]);
  });

  test("a version without dist.tarball cannot establish readiness", async () => {
    const reg = startRegistry([200], []);
    registries.push(reg);
    await expect(
      mod.waitForPublished?.(PKG.name, "9.9.9", {
        requireTarball: true,
        registry: reg.url,
        pollMs: 20,
        timeoutMs: 300,
      }),
    ).rejects.toThrow(/not ready after/);
    expect(reg.hits.length).toBeGreaterThan(0);
    expect(reg.downloads).toEqual([]);
  });

  test("neither a foreign URL nor a redirect can send the runner to another origin", async () => {
    const other = startRegistry([200]);
    const url = `${other.url}/dist/release.tgz`;
    const foreign = startRegistry([200], [200], url);
    const redirect = startRegistry([200], [() => Response.redirect(url)]);
    registries.push(other, foreign, redirect);
    for (const reg of [foreign, redirect]) {
      await expect(
        mod.waitForPublished?.(PKG.name, "9.9.9", {
          registry: reg.url,
          requireTarball: true,
          pollMs: 20,
          timeoutMs: 300,
        }),
      ).rejects.toThrow(/not ready after/);
      expect(reg.hits.length).toBeGreaterThan(0);
    }
    expect(redirect.downloads.length).toBeGreaterThan(0);
    expect(other.downloads).toEqual([]);
  });

  test("retries empty and stalled 200 responses until a download finishes", async () => {
    const reg = startRegistry(
      [200],
      [
        () => new Response(null),
        () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new Uint8Array([1]));
              },
            }),
          ),
        200,
      ],
    );
    registries.push(reg);
    await mod.waitForPublished?.(PKG.name, "9.9.9", {
      registry: reg.url,
      requireTarball: true,
      pollMs: 20,
      attemptMs: 500,
      timeoutMs: 4_000,
    });
    expect(reg.downloads).toEqual([200, 200, 200]);
  });

  test("metadata-only polling returns once the version lands without a download", async () => {
    const reg = startRegistry([
      { status: 404, hasVersion: false },
      { status: 404, hasVersion: false },
      { status: 200, hasVersion: true },
    ]);
    registries.push(reg);
    await mod.waitForPublished?.(PKG.name, "9.9.9", {
      registry: reg.url,
      pollMs: 20,
      timeoutMs: 5_000,
    });
    expect(reg.hits.length).toBeGreaterThanOrEqual(3);
    expect(reg.downloads).toEqual([]);
  });

  test("treats a 500 as not-yet-published and keeps waiting", async () => {
    const reg = startRegistry([
      { status: 500, hasVersion: false },
      { status: 200, hasVersion: true },
    ]);
    registries.push(reg);
    await mod.waitForPublished?.(PKG.name, "9.9.9", {
      registry: reg.url,
      pollMs: 20,
      timeoutMs: 5_000,
    });
    expect(reg.hits).toHaveLength(2);
  });

  test("throws once the deadline passes while the version is absent", async () => {
    const reg = startRegistry([{ status: 404, hasVersion: false }]);
    registries.push(reg);
    await expect(
      mod.waitForPublished?.(PKG.name, "9.9.9", {
        registry: reg.url,
        pollMs: 20,
        timeoutMs: 200,
      }),
    ).rejects.toThrow(/not ready after/);
    // The bound fires only after real polling, not on the first miss.
    expect(reg.hits.length).toBeGreaterThanOrEqual(2);
  });

  // The fail-before witness. The version endpoint and the packument can
  // become visible at different times: a 200 on the version endpoint says
  // nothing about installability, because `npm install` resolves from the
  // packument and ETARGETs when the version is absent from its versions
  // map. A gate that stops at a status code completes here and re-creates
  // the receiver race; the gate must keep polling until the packument
  // itself carries the version.
  test("a packument that lacks the version keeps waiting even when it answers 200", async () => {
    const reg = startRegistry([
      { status: 200, hasVersion: false },
      { status: 200, hasVersion: false },
      { status: 200, hasVersion: true },
    ]);
    registries.push(reg);
    await mod.waitForPublished?.(PKG.name, "9.9.9", {
      registry: reg.url,
      pollMs: 20,
      timeoutMs: 3_000,
    });
    // Completion happened only after the flip: two not-ready packuments,
    // then the ready one — and nothing served beyond the plan.
    expect(reg.hits.length).toBeGreaterThanOrEqual(3);
    expect(reg.hits).toHaveLength(3);
  });

  test("the publication deadline aborts an in-flight registry request", async () => {
    const sockets = new Set<Socket>();
    const deadline = new AbortController();
    let now = Date.now();
    let received = false;
    const server = createServer((socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      socket.once("data", () => {
        // Expire only once the real fetch is waiting for a response.
        received = true;
        now += 500;
        deadline.abort();
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    const timeout = spyOn(AbortSignal, "timeout").mockReturnValue(
      deadline.signal,
    );
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    try {
      if (!mod.waitForPublished) throw new Error("Missing waitForPublished");
      const pending = mod.waitForPublished(PKG.name, "9.9.9", {
        registry: `http://127.0.0.1:${port}`,
        timeoutMs: 500,
      });
      const hung = new Promise<never>((_, reject) => {
        watchdog = setTimeout(
          () =>
            reject(
              new Error(
                received
                  ? "Registry fetch ignored cancellation"
                  : "Registry received no request",
              ),
            ),
          10_000,
        );
      });
      await expect(Promise.race([pending, hung])).rejects.toThrow(
        /not ready after 1 attempt\(s\) and 500ms \(request timed out\)/,
      );
      expect(received).toBe(true);
      expect(timeout).toHaveBeenCalledWith(500);
    } finally {
      clearTimeout(watchdog);
      timeout.mockRestore();
      clock.mockRestore();
      for (const socket of sockets) socket.destroy();
      server.close();
    }
  }, 15_000);
});

const NODE = Bun.which("node");
const IS_WINDOWS = process.platform === "win32";

describe.skipIf(IS_WINDOWS || !NODE)("fanout-publish CLI, end to end", () => {
  const temps: string[] = [];
  const registries: Registry[] = [];
  afterAll(() => {
    for (const r of registries) r.server.stop();
    for (const t of temps) rmSync(t, { recursive: true, force: true });
  });

  function setup(plan: PlanEntry[], tarballs?: number[]) {
    const reg = startRegistry(plan, tarballs);
    registries.push(reg);
    const dir = mkdtempSync(join(tmpdir(), "osi-fanout-"));
    temps.push(dir);
    const binDir = join(dir, "bin");
    mkdirSync(binDir);
    const ghLog = join(dir, "gh.log");
    const ghPath = join(binDir, "gh");
    // The fake logs to $GH_LOG at runtime, not to a path baked in at setup:
    // the probes and the leg each point GH_LOG at their own log file, and
    // the never-seen leg's "nothing was dispatched" assertion stays honest.
    //
    // It drains stdin before exiting because the CLI writes the dispatch
    // body to the fake's stdin (--input -): a fake that exits without
    // reading can lose the race against node's write under CI load (measured
    // on ubuntu-latest: spawnSync gh EPIPE on one dispatch of three while
    // the others succeeded). The real gh always reads the body, so the fake
    // must too.
    writeFileSync(
      ghPath,
      [
        "#!/bin/sh",
        "cat > /dev/null 2>/dev/null",
        'printf \'%s\\n\' "$*" >> "$GH_LOG"',
        "exit 0",
        "",
      ].join("\n"),
    );
    chmodSync(ghPath, 0o755);
    // Probe the fake gh by exec'ing it directly. If this runner cannot
    // execute the fake (noexec mount, lost +x, bad shebang), fail here with
    // the exact errno instead of letting it surface as an opaque exit 1
    // several assertions downstream.
    const probeLog = join(dir, "probe.log");
    const probe = Bun.spawnSync([ghPath], {
      env: { GH_LOG: probeLog },
      // stdin ignore, not inherit: the fake drains its stdin, and an
      // inherited TTY would block the drain forever.
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    if (probe.exitCode !== 0) {
      throw new Error(
        `fake gh at ${ghPath} will not execute (exit ${probe.exitCode}): ${probe.stderr.toString()}`,
      );
    }
    // Probe 2: does PATH resolution land on the fake and not the runner's
    // real gh? The fake logs its argv; the real gh --version prints a banner
    // and logs nothing. An empty log means execvp("gh") skipped the fake —
    // which is exactly how a dispatch leg fails anonymously on a runner that
    // ships a real gh.
    const resolveLog = join(dir, "resolve.log");
    const resolved = Bun.spawnSync(["gh", "--version"], {
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
        GH_LOG: resolveLog,
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const fakeRan =
      existsSync(resolveLog) && readFileSync(resolveLog, "utf8").trim() !== "";
    if (!fakeRan) {
      throw new Error(
        `PATH resolution for "gh" did not land on the fake at ${ghPath}: exit ${resolved.exitCode}, stdout ${resolved.stdout.toString().slice(0, 200)}`,
      );
    }
    console.log(`fanout CLI legs: fake bin ${binDir}, registry ${reg.url}`);
    return { reg, ghLog, binDir };
  }

  // Bun.spawn, not Bun.spawnSync: the registry server lives in THIS process,
  // and a synchronous wait would freeze the event loop that has to answer the
  // CLI's fetches — the CLI and its registry would deadlock each other.
  async function runCli(env: Record<string, string>) {
    const proc = Bun.spawn([NODE!, SCRIPT, "--engine-version", "9.9.9"], {
      cwd: REPO_ROOT,
      env: { ...process.env, ...env },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    return { exitCode, stdout, stderr };
  }

  // A failing leg must name the CLI's own output: an exit code alone cannot
  // distinguish a dispatch failure from a wait failure from an environment
  // refusal, and each has a different fix.
  function why(res: { exitCode: number; stdout: string; stderr: string }) {
    return `exit=${res.exitCode}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`;
  }

  test("a version the registry has never seen: exits non-zero, dispatches nothing", async () => {
    const { reg, ghLog, binDir } = setup([{ status: 404, hasVersion: false }]);
    const res = await runCli({
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      FANOUT_NPM_REGISTRY: reg.url,
      FANOUT_READY_POLL_MS: "50",
      FANOUT_READY_TIMEOUT_MS: "1500",
      GH_LOG: ghLog,
    });
    expect(res.exitCode, why(res)).toBe(1);
    expect(res.stderr, why(res)).toMatch(/not ready after/);
    const dispatched = existsSync(ghLog) ? readFileSync(ghLog, "utf8") : "";
    expect(dispatched.trim(), why(res)).toBe("");
  });

  test("a listed version with a missing tarball exits without dispatching", async () => {
    const { reg, ghLog, binDir } = setup([200], [404]);
    const res = await runCli({
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      FANOUT_NPM_REGISTRY: reg.url,
      FANOUT_READY_POLL_MS: "50",
      FANOUT_READY_TIMEOUT_MS: "1500",
      GH_LOG: ghLog,
    });
    expect(res.exitCode, why(res)).toBe(1);
    expect(res.stdout, why(res)).toMatch(/tarball HTTP 404/);
    expect(reg.downloads.length).toBeGreaterThan(0);
    expect(existsSync(ghLog), why(res)).toBe(false);
  });

  test("dispatch waits for both the version and its delayed tarball", async () => {
    const { reg, ghLog, binDir } = setup([404, 404, 200], [404, 200]);
    const res = await runCli({
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      FANOUT_NPM_REGISTRY: reg.url,
      FANOUT_READY_POLL_MS: "50",
      FANOUT_READY_TIMEOUT_MS: "5000",
      GH_LOG: ghLog,
    });
    expect(res.exitCode, why(res)).toBe(0);
    const dispatched = readFileSync(ghLog, "utf8");
    expect(dispatched, why(res)).toContain("abogartz/ocsi-dsh");
    expect(dispatched, why(res)).toContain("abogartz/ocsi-pi");
    expect(dispatched, why(res)).toContain("abogartz/ocsi-oh-my-pi");
    expect(reg.hits.length).toBeGreaterThanOrEqual(3);
    expect(reg.downloads).toEqual([404, 200]);
  });

  test("an already-published version dispatches on the first check", async () => {
    const { reg, ghLog, binDir } = setup([{ status: 200, hasVersion: true }]);
    const res = await runCli({
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      FANOUT_NPM_REGISTRY: reg.url,
      FANOUT_READY_POLL_MS: "50",
      FANOUT_READY_TIMEOUT_MS: "5000",
      GH_LOG: ghLog,
    });
    expect(res.exitCode, why(res)).toBe(0);
    const lines = readFileSync(ghLog, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean);
    expect(lines, why(res)).toHaveLength(3);
    // First check wins: no extra polling once the version resolves.
    expect(reg.hits).toHaveLength(1);
    expect(reg.downloads).toEqual([200]);
  });
});
