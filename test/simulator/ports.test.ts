import { expect, spyOn, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { formatLine, parseLine } from "../../src/core/logfmt/format.ts";
import { captureHealth, captureLagLines } from "../../src/status/metrics.ts";
import { withTempStore } from "../helpers/temp-store.ts";
import { readEvidenceLog } from "../helpers/logfmt.ts";
import { runScenario } from "./scenario.ts";
import { resolveRepo } from "../../src/identity/repokey.ts";
import { loadAll } from "../../src/store/files/load.ts";

const store = withTempStore({ prefix: "osi-reference-ports-" });
const row = {
  type: "context",
  scope: "archive",
  content:
    "The archive rollout will evaluate retention policies before the next deployment.",
  status: "open",
};

test("commands and tool registration can be held or failed before lifecycle admission", async () => {
  await runScenario("startup ports", async (s) => {
    const h = s.host("host", { directory: store.root });
    const commands = h.commands.pause("commands");
    const tools = h.toolRegistration.pause("tools");
    const start = h.start();
    const failed = start.then(
      () => undefined,
      (error) => error,
    );
    await commands.entered;
    expect(h.tools.size).toBe(0);
    commands.resolve();
    await tools.entered;
    expect(h.registration.calls).toHaveLength(0);
    tools.reject(new Error("registration refused"));
    expect(await failed).toBeInstanceOf(Error);
    expect((await failed).message).toBe("registration refused");
    expect(h.tools.size).toBe(0);
  });
});

test("held transcript identity wins over the session fallback for a real write", async () => {
  await runScenario("directory precedence", async (s) => {
    const a = join(store.root, "a");
    const b = join(store.root, "b");
    mkdirSync(a);
    mkdirSync(b);
    const h = s.host("host", { directory: a });
    h.directories.set("writer", a);
    await h.start();
    const lookup = h.transcriptDirectoryReads.pause("identity");
    const write = h.invoke("writer", "memory_remember", row);
    expect(await lookup.entered).toBe("writer");
    expect(await loadAll()).toEqual([]);
    lookup.resolve(b);
    expect((await write).content).toStartWith("Remembered:");
    expect((await loadAll())[0]!.repo).toBe(resolveRepo(b).key);
    expect(h.sessionDirectoryReads.calls).toHaveLength(0);
  });
});

test("directory failures use the declared session fallback without inventing identity", async () => {
  await runScenario("directory fallback", async (s) => {
    const h = s.host("host", { directory: store.root });
    h.transcriptDirectoryReads.fail(new Error("transcript unavailable"));
    h.sessionDirectoryReads.reply(store.root);
    await h.start();
    expect(
      (await h.invoke("writer", "memory_remember", row)).content,
    ).toStartWith("Remembered:");
    expect(h.sessionDirectoryReads.calls).toEqual(["writer"]);
  });
});

test("startup describes the exact capture port configured after registration", async () => {
  await runScenario("lazy capture port", async (s) => {
    const h = s.host("host", {
      directory: store.root,
      options: { autoCapture: true },
    });
    const configured = h.host.capture;
    let reads = 0;
    Object.defineProperty(h.host, "capture", {
      get() {
        if (!h.registration.calls.length) return configured;
        return ++reads === 1 ? configured : { subscribedEvents: [] };
      },
    });
    await h.start();
    const load = readEvidenceLog().find((row) => row.ev === "plugin_load");
    expect(load).toMatchObject({
      capture: "on",
      subscribed: "[simulator.turn-end]",
    });
    expect(reads).toBe(1);
    const second = s.host("second", { directory: store.root });
    await second.start();
    const loads = readEvidenceLog().filter((row) => row.ev === "plugin_load");
    expect(loads).toHaveLength(2);
    expect(load?.setup_instance).toMatch(/^[a-f0-9-]{36}$/);
    expect(loads[1]?.setup_instance).toBe(load?.setup_instance);
    expect(Number(loads[1]?.setup_seq)).toBeGreaterThan(
      Number(load?.setup_seq),
    );
  });
});

test("fresh processes have distinct setup IDs and cannot order tied heartbeats", async () => {
  const script = join(import.meta.dir, "startup-heartbeat.ts");
  for (const mode of ["on", "off"]) {
    const child = Bun.spawn([process.execPath, script, store.root, mode], {
      env: { ...process.env },
      stderr: "inherit",
      stdout: "ignore",
      timeout: 10000,
    });
    expect(await child.exited).toBe(0);
  }

  // Include yesterday in case the two startups straddle UTC midnight.
  const loads = (await captureLagLines(2))
    .map(parseLine)
    .filter((row) => row?.ev === "plugin_load");
  expect(loads).toHaveLength(2);
  const on = loads.find((row) => row?.capture === "on");
  const off = loads.find((row) => row?.capture === "off");
  expect(on?.setup_instance).toBeString();
  expect(off?.setup_instance).toBeString();
  expect(on?.setup_instance).not.toBe(off?.setup_instance);

  const ts = "2026-01-01T00:00:00.000Z";
  const active = formatLine({ ...on, ts });
  const disabled = formatLine({ ...off, ts });
  const enabled = captureHealth([active]);
  expect(enabled.state).toBe("on");
  expect(enabled.settings).toBeDefined();
  expect(captureHealth([disabled]).state).toBe("off");
  for (const lines of [
    [active, disabled],
    [disabled, active],
  ]) {
    const health = captureHealth(lines);
    expect(health.state).toBe("unknown");
    expect(health.settings).toBeUndefined();
  }
}, 30000);

test("capability profiles expose absent ports and suppress unavailable delivery", async () => {
  await runScenario("degraded host", async (s) => {
    const h = s.host("host", {
      directory: store.root,
      compaction: "unavailable",
      options: { autoCapture: true },
      capabilities: {
        commands: false,
        defaultModel: false,
        transcriptDirectory: false,
        sessionDirectory: false,
        system: false,
        toolResults: false,
        observedToolResults: false,
        usageReceipts: false,
      },
    });
    const runtime = await h.start();
    expect(h.host.installCommands).toBeUndefined();
    expect(h.host.tools.directories.fromSession).toBeUndefined();
    expect(h.host.tools.directories.fromTranscript).toBeUndefined();
    expect(runtime.capabilities.capture.defaultModel).toBe(false);
    expect(runtime.capabilities.compaction).toBe("unavailable");
    expect(
      readEvidenceLog().find((row) => row.ev === "plugin_load"),
    ).toMatchObject({
      capture: "on",
      capture_triggers: "[idle]",
      capture_model_policy: "session_only",
      capture_every_n_turns: "5",
      capture_extra_inference: "true",
    });
    const observed = { callID: "c", tool: "read", text: "visible" };
    expect(
      await h.context("reader", { observedResults: [observed] }),
    ).toMatchObject({ system: [], attemptedSystem: [], observedResults: [] });
    expect(h.commands.calls).toHaveLength(0);
  });
});

test("model resolution is session-specific and failures and missing models remain controllable", async () => {
  await runScenario("model resolution", async (s) => {
    const h = s.host("host", { directory: store.root });
    h.resolveModel = (sid) =>
      sid === "missing" ? null : { providerID: "fixture", id: String(sid) };
    expect(await h.host.capture.defaultModel!("one")).toEqual({
      providerID: "fixture",
      id: "one",
    });
    expect(await h.host.capture.defaultModel!("missing")).toBeNull();
    h.resolveModel = () => {
      throw new Error("model unavailable");
    };
    await expect(h.host.capture.defaultModel!("failed")).rejects.toThrow(
      "model unavailable",
    );
    expect(h.modelLookups).toEqual(["one", "missing", "failed"]);
  });
});

test("idle event failures keep private text out of warnings and raw evidence", async () => {
  const marker = "private idle failure";
  const warning = spyOn(console, "warn").mockImplementation(() => {});
  try {
    await runScenario("idle event failure", async (s) => {
      const h = s.host("host", {
        directory: store.root,
        options: { autoCapture: true },
      });
      const handled = Promise.withResolvers<void>();
      h.host.capture.turnEndEvents = async function* () {
        // A throwing getter fails inside the event body while the iterator stays healthy.
        yield {
          get sessionID(): string {
            throw new Error(marker);
          },
        };
        handled.resolve();
      };
      await h.start();
      await handled.promise;
      expect(h.generation.calls).toHaveLength(0);
    });

    const warnings = warning.mock.calls.map((args) => args.join(" "));
    expect(warnings.join("\n")).not.toContain(marker);
    expect(warnings).toContain(
      "[opencode-self-improvement] auto-capture (idle) hook failed (ignored): capture_threw",
    );
    const lines = await captureLagLines(2);
    expect(lines.join("\n")).not.toContain(marker);
    const refusal = lines
      .map(parseLine)
      .find((row) => row?.ev === "auto_capture_refused");
    expect(refusal).toMatchObject({
      session: "?",
      trigger: "idle",
      reason: "capture_threw",
    });
    expect(refusal).not.toHaveProperty("error");
  } finally {
    warning.mockRestore();
  }
});

test("lifecycle errors reach diagnostics before cleanup and are dropped afterward", async () => {
  const warning = spyOn(console, "warn").mockImplementation(() => {});
  try {
    await runScenario("error delivery", async (s) => {
      const h = s.host("host", { directory: store.root });
      await h.start();
      await h.emit("error", new Error("stream ended"));
      expect(warning).toHaveBeenCalledTimes(1);
      await h.dispose();
      await h.emit("error", new Error("late"));
      expect(warning).toHaveBeenCalledTimes(1);
    });
  } finally {
    warning.mockRestore();
  }
});

test("disposal joins asynchronous model resolution before finishing the admitted pass", async () => {
  await runScenario("dispose during model lookup", async (s) => {
    const h = s.host("host", {
      directory: store.root,
      options: { autoCapture: true },
    });
    await h.start();
    const model = h.modelReads.pause("default model");
    const turn = h.turnEnd("writer");
    expect(await model.entered).toBe("writer");
    const cleanup = h.dispose();
    model.resolve({ providerID: "fixture", id: "capture" });
    await Promise.all([cleanup, turn]);
    expect(h.transcriptReads.calls).toHaveLength(1);
    expect(h.generation.calls).toHaveLength(0);
    expect(await loadAll()).toEqual([]);
  });
});

test("capture cancels when a session moves away and back during transcript lookup", async () => {
  await runScenario("move during transcript lookup", async (s) => {
    const a = join(store.root, "a");
    const b = join(store.root, "b");
    mkdirSync(a);
    mkdirSync(b);
    const h = s.host("host", { directory: a, options: { autoCapture: true } });
    const fact = "The nightly archive job keeps fourteen days of tarballs.";
    h.transcripts.set("writer", [
      {
        role: "user",
        text: `Remember that ${fact} The archive change is finished and the importer respects the staging limit. Remember the retention policy when wiring the archive importer and preparing the next deployment to the staging environment.`,
      },
    ]);
    await h.start();
    await h.ground("writer");
    const transcript = h.transcriptReads.pause("transcript lookup");
    const turn = h.turnEnd("writer");
    await transcript.entered;
    await h.move("writer", b);
    await h.move("writer", a);
    transcript.resolve([
      { role: "user", text: "Private project B facts. ".repeat(20) },
    ]);
    await turn;
    expect(h.generation.calls).toHaveLength(0);
    expect(await loadAll()).toEqual([]);
  });
});
