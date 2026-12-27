import { afterEach, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { SESSION_CAP } from "../../src/core/lru.ts";
import {
  resetSessionScopes,
  sessionBindingToken,
  sessionDir,
  sessionDirFirm,
} from "../../src/identity/repokey.ts";
import { createSessionContext } from "../../src/identity/session-context.ts";
import { loadAll } from "../../src/store/files/load.ts";
import { withTempStore } from "../helpers/temp-store.ts";
import { runScenario } from "../simulator/scenario.ts";

const store = withTempStore({ prefix: "osi-binding-" });
afterEach(resetSessionScopes);

// Only the session row places the writer in B. Directory events populate
// the binding cache without going through the row lookup cache.
for (const [state, others, next] of [
  ["active", 10, "prompt"],
  ["active", SESSION_CAP, "prompt"],
  ["idle", SESSION_CAP, "prompt"],
  ["idle", SESSION_CAP, "direct save"],
  ["idle", SESSION_CAP, "context then prompt"],
  ["mixed", SESSION_CAP, "prompt"],
] as const)
  test(`${state} writer, ${others} other sessions, then ${next}`, async () => {
    const a = join(store.root, "repoA");
    const b = join(store.root, "repoB");
    mkdirSync(a);
    mkdirSync(b);
    await runScenario("binding eviction", async (scenario) => {
      const host = scenario.host("server", { directory: a });
      await host.start();
      host.directories.set("writer", b);
      await host.request("writer", "hello");
      const token = sessionBindingToken("writer");
      expect(token).toBeDefined();
      for (let i = 0; i < others; i++) {
        const sid = `other-${i}`;
        if (state === "mixed" && i < others - 1) {
          host.directories.set(sid, a);
          await host.request(sid, "hello");
        } else await host.move(sid, a);
        if (state === "active") await host.context("writer");
      }
      if (state === "active") expect(sessionBindingToken("writer")).toBe(token);
      else expect(sessionDir("writer")).toBeUndefined();
      if (next === "context then prompt") await host.context("writer");
      if (next !== "direct save") await host.request("writer", "next");
      await host.invoke("writer", "memory_remember", {
        type: "context",
        scope: "infra",
        content: "The omega gateway flushes every 90 seconds",
        status: "open",
      });
      expect((await loadAll()).map((row) => row.repoPath)).toEqual([b]);
      expect(
        host.sessionDirectoryReads.calls.filter((id) => id === "writer"),
      ).toHaveLength(state === "active" ? 1 : 2);
    });
  });

for (const source of ["move", "transcript"])
  test(`a firm ${source} after a row miss permits a shared reread after eviction`, async () => {
    const a = join(store.root, "repoA");
    const b = join(store.root, "repoB");
    mkdirSync(a);
    mkdirSync(b);
    await runScenario("miss then firm binding", async (scenario) => {
      const host = scenario.host("server", { directory: a });
      await host.start();
      await host.request("writer", "unknown");
      expect(sessionDirFirm("writer")).toBeUndefined();
      if (source === "move") await host.move("writer", b);
      else {
        host.directories.set("writer", b);
        host.transcriptDirectories.set("writer", b);
        await host.request("writer", "known");
        host.transcriptDirectories.delete("writer");
      }
      expect(sessionDirFirm("writer")).toBe(b);
      for (let i = 0; i < SESSION_CAP; i++) await host.move(`other-${i}`, a);
      expect(sessionDir("writer")).toBeUndefined();

      const lookup = host.sessionDirectoryReads.pause("fresh row");
      const save = (scope: string, content: string) =>
        host.invoke("writer", "memory_remember", {
          type: "context",
          status: "open",
          scope,
          content,
        });
      const first = save("infra", "The omega gateway flushes every 90 seconds");
      await Promise.race([lookup.entered, first]);
      const second = save(
        "shipping",
        "The packing line pauses during inventory recounts.",
      );
      await new Promise<void>((resolve) => setImmediate(resolve));
      lookup.resolve(b);
      await Promise.all([first, second]);
      expect(host.sessionDirectoryReads.calls).toEqual(["writer", "writer"]);
      expect((await loadAll()).map((row) => row.repoPath)).toEqual([b, b]);
    });
  });

for (const setup of [true, false])
  test(`cache a missing row until eviction (setup directory: ${setup})`, async () => {
    const instanceDir = setup ? store.root : undefined;
    let attempts = 0;
    const identity = createSessionContext(
      {
        async fromSession() {
          attempts++;
          return undefined;
        },
      },
      { instanceDir, liveRoot: store.root },
    );
    const bind = identity.bindSessionIdentity;
    await bind("unknown");
    await bind("unknown");
    expect(attempts).toBe(1);
    expect(sessionDir("unknown")).toBe(instanceDir);
    expect(sessionDirFirm("unknown")).toBeUndefined();
    for (let i = 0; i < SESSION_CAP; i++) await bind(`other-${i}`);
    expect(sessionDir("unknown")).toBeUndefined();
    await bind("unknown");
    expect(attempts).toBe(SESSION_CAP + 2);
  });
