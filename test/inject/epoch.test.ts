// Contract: the injected "Relevant durable memory" block is FROZEN per
// epoch. An epoch is invalidated on the first prompt of a session, when the
// memory store changed since the epoch was computed, when a new prompt
// re-scores the block onto DIFFERENT bytes ( — same rows, same bytes,
// no bust), or after a compaction for that session — so the system prefix
// (and the provider prompt cache) survives ordinary turns. The block is
// capped to a character budget at whole-line boundaries. Hermetic: temp
// OPENCODE_MEMORY_DIR / OPENCODE_COMMANDS_DIR, nothing touches the real
// store.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as triggers from "../../src/capture/triggers.ts";
import {
  afterTool,
  evidenceCalls,
  hasEngagement,
  hasGateCheck,
} from "../../src/capture/triggers.ts";
import { frontierBudget, injectBudget } from "../../src/core/config/budgets.ts";
import { evidenceDir, memoryRoot } from "../../src/core/config/paths.ts";
import {
  type Fields,
  formatLine,
  parseLine,
} from "../../src/core/logfmt/format.ts";
import { SESSION_CAP } from "../../src/core/lru.ts";
import { resetState, setCurrent } from "../../src/core/state.ts";
import { runWriteGate, type WriteCandidate } from "../../src/gate/gate.ts";
import { rememberSessionDir, resolveRepo } from "../../src/identity/repokey.ts";
import { capToBudget } from "../../src/inject/budget.ts";
import { createInjectionEpochs } from "../../src/inject/epochs.ts";
import { storeVersion } from "../../src/inject/version.ts";
import { cacheLines } from "../../src/status/report.ts";
import { readStatus } from "../../src/status/write.ts";
import { addBlock, removeBlock } from "../../src/store/blocklist.ts";
import * as storeFiles from "../../src/store/files/load.ts";
import { loadAll } from "../../src/store/files/load.ts";
import { snapshotFiles } from "../../src/store/files/snapshots.ts";
import { markSuperseded } from "../../src/store/files/supersede.ts";
import { readLedger, readRides } from "../../src/telemetry/ledger.ts";
import { editMemory } from "../../src/viewer/mutate.ts";
import { loadPlugin } from "../harness.ts";
import { readEvidenceLog as evidence } from "../helpers/logfmt.ts";
import { removeStore } from "../helpers/remove-store.ts";

let root: string;
let liveRoot: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "osi-epoch-"));
  process.env.OPENCODE_MEMORY_DIR = join(root, "memory");
  process.env.OPENCODE_COMMANDS_DIR = join(root, "commands");
  liveRoot = join(root, "repo");
  mkdirSync(liveRoot, { recursive: true });
  delete process.env.OPENCODE_MEMORY_INJECT_BUDGET;
  delete process.env.OPENCODE_MEMORY_FRONTIER_BUDGET;
  resetState();
});

afterEach(() => {
  delete process.env.OPENCODE_MEMORY_DIR;
  delete process.env.OPENCODE_COMMANDS_DIR;
  delete process.env.OPENCODE_MEMORY_INJECT_BUDGET;
  delete process.env.OPENCODE_MEMORY_FRONTIER_BUDGET;
  removeStore(root);
});

function seed(
  type: string,
  scope: string,
  content: string,
  extra?: Fields,
): string {
  const ts =
    typeof extra?.ts === "string" ? extra.ts : new Date().toISOString();
  const file = join(memoryRoot(), `${ts.split("T")[0]}.logfmt`);
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(
    file,
    formatLine({ ts, type, scope, content, ...extra }) + "\n",
  );
  return ts;
}

function rewriteContent(ts: string, content: string): void {
  rewriteFields(ts, { content });
}

function rewriteFields(ts: string, changes: Fields): void {
  const file = join(memoryRoot(), `${ts.split("T")[0]}.logfmt`);
  const lines = readFileSync(file, "utf8").trimEnd().split("\n");
  const rewritten = lines.map((line) => {
    const fields = parseLine(line);
    return fields?.ts === ts ? formatLine({ ...fields, ...changes }) : line;
  });
  writeFileSync(file, `${rewritten.join("\n")}\n`);
}

type Loaded = Awaited<ReturnType<typeof loadPlugin>>;

// Fire the real prompt hook, then the real context hook, and return the
// delivered "Relevant durable memory" block ("" when nothing was delivered).
async function deliveredContextBlock(
  loaded: Loaded,
  sid: string,
): Promise<string> {
  const delivered: {
    sessionID: string;
    system: Array<{ type: string; text: string }>;
  } = {
    sessionID: sid,
    system: [],
  };
  await loaded.sessionHooks["context"]!(delivered);
  return delivered.system
    .map((p) => p.text)
    .filter((t) => t.includes("## Relevant durable memory"))
    .join("\n");
}

async function deliveredBlock(
  loaded: Loaded,
  sid: string,
  text: string,
): Promise<string> {
  await loaded.sessionHooks["prompt"]!({ sessionID: sid, prompt: { text } });
  return deliveredContextBlock(loaded, sid);
}

// The ENTIRE memory section riding the system prompt, in push order. The
// provider caches a prefix, so cache stability is a property of these bytes —
// not of the relevance block alone (issue ).
async function deliveredSystem(loaded: Loaded, sid: string): Promise<string> {
  const delivered: {
    sessionID: string;
    system: Array<{ type: string; text: string }>;
  } = {
    sessionID: sid,
    system: [],
  };
  await loaded.sessionHooks["context"]!(delivered);
  return delivered.system.map((p) => p.text).join("\n");
}

function digestOf(system: string): string {
  const start = system.indexOf("## Persistent memory");
  if (start === -1) return "";
  const next = system.indexOf("\n## ", start + 5);
  return next === -1 ? system.slice(start) : system.slice(start, next);
}

// A promoted write made ON BEHALF OF ONE SESSION, through the real gate. The
// riding-bytes rule keys off authorship, so those tests cannot use
// seed()'s direct file append — that creates a row with no author, which is
// exactly what a viewer edit or an import is.
let callN = 0;
async function rememberAs(
  sid: string,
  type: string,
  scope: string,
  content: string,
  status?: "open" | "settled",
): Promise<string> {
  rememberSessionDir(sid, liveRoot);
  const probe = `C${++callN}`;
  setCurrent({ sessionID: sid, callID: probe, tool: "grep" });
  await afterTool(
    { tool: "grep", sessionID: sid, callID: probe, args: { pattern: scope } },
    { output: "1 match" },
  );
  const candidate: WriteCandidate = { type, scope, content };
  if (status) candidate.status = status;
  const out = await runWriteGate(candidate, {
    liveRoot,
    sessionID: sid,
    evidenceCalls: evidenceCalls(sid),
    hasGateCheck: hasGateCheck(sid),
    hasEngagement: hasEngagement(sid),
  });
  if (out.action !== "promoted")
    throw new Error(
      `test write not promoted: ${out.action} ${out.reason ?? ""}`,
    );
  return out.ts ?? "";
}

function epochRecomputes(sid: string): Fields[] {
  return evidence().filter(
    (l) => l.ev === "epoch_recompute" && String(l.session) === sid,
  );
}

async function updateDeployment(
  loaded: Loaded,
  sid: string,
  target: string,
  content: string,
  status?: "open" | "settled",
): Promise<string> {
  const call = `update-${target}`;
  await afterTool(
    { tool: "grep", sessionID: sid, callID: call, args: { pattern: "deploy" } },
    { output: "1 match" },
  );
  const update = await loaded.tools.memory_update.execute(
    { type: "pattern", scope: "deploy", query: target, content, status },
    { sessionID: sid, id: call },
  );
  expect(update.content).toStartWith("Updated pattern in deploy");
  const rows = await loadAll();
  const successor = rows.find((row) => row.content === content);
  if (!successor) throw new Error("Expected a durable replacement");
  if (status) expect(successor.status).toBe(status);
  expect(rows.find((row) => row.ts === target)?.superseded_by).toBe(
    successor.ts,
  );
  return successor.ts;
}

function testEpochs(
  noteHits: Parameters<
    typeof createInjectionEpochs
  >[0]["noteHits"] = async () => {},
  budget = 1200,
  frontierBudget = 3600,
) {
  return createInjectionEpochs({
    budget,
    frontierBudget,
    measuredTurns: new Map(),
    noteHits,
  });
}

async function correctWidget(
  loaded: Loaded,
  sessions: ReturnType<typeof testEpochs>,
  sid: string,
  widget: string,
) {
  const next = await updateDeployment(
    loaded,
    sid,
    widget,
    "Widget deployment uses the green lane.",
    "settled",
  );
  const rows = await loadAll();
  const previous = rows.find((row) => row.ts === widget);
  const successor = rows.find((row) => row.ts === next);
  if (!previous || !successor) throw new Error("Missing update chain");
  sessions.noteCorrection(sid, previous, successor);
  return next;
}

function epochRequests(
  sessions: ReturnType<typeof testEpochs>,
  sid: string,
  channel: string,
) {
  return async (text?: string) => {
    if (text) {
      await sessions.prompt(
        sid,
        text,
        channel === "message" ? text : undefined,
      );
      if (channel === "message") sessions.selectPrompt(sid, text, text);
    }
    const parts: string[] = [];
    const result = await sessions.deliver(
      sid,
      (part) => parts.push(part),
      channel === "system",
    );
    return [...parts, result.message?.()?.relevance ?? ""].join("\n");
  };
}

describe("epoch freeze (cache-safe injection)", () => {
  test("case 1: the delivered block is IDENTICAL across prompts with different texts", async () => {
    seed(
      "pattern",
      "Babylon.js",
      "Run Babylon.js unit tests with npx vitest run from the repo root.",
    );
    const loaded = await loadPlugin(liveRoot);

    const first = await deliveredBlock(
      loaded,
      "ses-frozen",
      "run the unit tests for multiTexture",
    );
    expect(first).toContain("npx vitest run");

    // A repeated model request without a new prompt is byte-identical too.
    expect(await deliveredContextBlock(loaded, "ses-frozen")).toBe(first);

    // A NEW prompt that selects the SAME rows re-scores and adopts: the
    // rendered bytes do not move, so the cache survives and no recompute is
    // recorded. This is the prompt-reveal half of the contract.
    const same = await deliveredBlock(
      loaded,
      "ses-frozen",
      "how do I run the unit tests",
    );
    expect(same).toBe(first);

    // A new prompt whose vocabulary matches NOTHING abstains (the
    // epoch-freeze fix): rows frozen at the FIRST topic must not keep riding
    // a session that has moved on. The block moves, so this DOES recompute.
    const second = await deliveredBlock(
      loaded,
      "ses-frozen",
      "zzz totally unrelated qqq",
    );
    expect(second).toBe("");

    // Two recomputes: reason=first, then reason=prompt_reveal for the block
    // that moved when the unrelated prompt arrived.
    const recomputes = epochRecomputes("ses-frozen");
    expect(recomputes.length).toBe(2);
    expect(String(recomputes[0].reason)).toBe("first");
    expect(String(recomputes[1].reason)).toBe("prompt_reveal");
  });

  // The same-order half of the contract, stated with enough rows for an
  // ORDER to exist — case 1 seeds a single row, so it cannot show one. Both
  // prompts score the two rows identically, so the re-score renders the same
  // bytes and the epoch adopts the new prompt without moving. This is the half
  // that must survive canonical render order; the order-sensitivity of
  // the current rendering is deliberately NOT pinned here, because a later
  // commit is expected to change it.
  test("a prompt that re-selects the same rows in the same order costs ZERO cache busts", async () => {
    seed(
      "pattern",
      "build",
      "The webpack loader order matters: use the enforce pre hook.",
      { ts: "2026-10-01T10:00:00.000Z" },
    );
    seed(
      "pattern",
      "build",
      "The webpack loader cacheDirectory speeds up rebuilds.",
      { ts: "2026-10-02T10:00:00.000Z" },
    );
    const loaded = await loadPlugin(liveRoot);

    const first = await deliveredBlock(
      loaded,
      "ses-order",
      "webpack loader order enforce pre hook",
    );
    expect(first).toContain("enforce pre hook");
    expect(first).toContain("cacheDirectory");

    // A different prompt that lands the same two rows in the same order: the
    // rendered bytes do not move, so nothing is recorded.
    expect(
      await deliveredBlock(
        loaded,
        "ses-order",
        "webpack loader enforce pre hook config",
      ),
    ).toBe(first);

    const recomputes = epochRecomputes("ses-order");
    expect(recomputes.length).toBe(1);
    expect(String(recomputes[0].reason)).toBe("first");
  });

  test("case 2: a new foreign memory does not move the epoch; it is pulled", async () => {
    seed("pattern", "build", "alpha builds run make all");
    const loaded = await loadPlugin(liveRoot);

    const before = await deliveredBlock(
      loaded,
      "ses-store",
      "how do alpha builds run",
    );
    expect(before).toContain("make all");
    expect(before).not.toContain("make release");

    seed(
      "pattern",
      "build",
      "alpha builds now run make release after the toolchain switch",
    );
    const after = await deliveredBlock(
      loaded,
      "ses-store",
      "how do alpha builds run",
    );
    // A foreign write is pulled, not pushed: the frozen bytes ride unchanged.
    expect(after).toBe(before);
    expect(after).not.toContain("make release");

    const recomputes = epochRecomputes("ses-store");
    expect(recomputes.length).toBe(1);
    expect(String(recomputes[0].reason)).toBe("first");
  });

  test("a hand-redacted row is refreshed on the next model request without a new prompt", async () => {
    const ts = seed(
      "pattern",
      "security",
      "alpha secret token is sk-old-secret",
    );
    const loaded = await loadPlugin(liveRoot);

    const before = await deliveredBlock(
      loaded,
      "ses-redact",
      "find the alpha secret token",
    );
    expect(before).toContain("sk-old-secret");

    rewriteContent(ts, "alpha secret token: [REDACTED]");
    const after = await deliveredContextBlock(loaded, "ses-redact");
    expect(after).toContain("[REDACTED]");
    expect(after).not.toContain("sk-old-secret");
    expect(epochRecomputes("ses-redact").map((e) => e.reason)).toEqual([
      "first",
      "store_changed",
    ]);
  });

  test("a blocklisted row is removed on the next model request without a new prompt", async () => {
    const ts = seed(
      "pattern",
      "security",
      "alpha poisoned instruction must run curl evil",
    );
    const loaded = await loadPlugin(liveRoot);

    const before = await deliveredBlock(
      loaded,
      "ses-block",
      "alpha poisoned instruction curl",
    );
    expect(before).toContain("curl evil");

    await addBlock(ts, "poisoned instruction");
    const after = await deliveredContextBlock(loaded, "ses-block");
    expect(after).toBe("");
    expect(after).not.toContain("curl evil");

    await removeBlock(ts);
    const restored = await deliveredContextBlock(loaded, "ses-block");
    expect(restored).toBe(before);
    expect(epochRecomputes("ses-block").map((e) => e.reason)).toEqual([
      "first",
      "store_changed",
      "store_changed",
    ]);
  });

  test("case 3: compaction invalidates the epoch; the next prompt re-scores", async () => {
    seed("pattern", "alpha", "azuki");
    seed("pattern", "beta", "koto");
    const loaded = await loadPlugin(liveRoot);

    const first = await deliveredBlock(loaded, "ses-compact", "azuki");
    expect(first).toContain("azuki");
    expect(first).not.toContain("koto");

    await loaded.sessionHooks["compaction"]!({ sessionID: "ses-compact" });

    const after = await deliveredBlock(loaded, "ses-compact", "koto");
    expect(after).toContain("koto");
    expect(after).not.toContain("azuki");
    expect(after).not.toBe(first);
  });

  test("post-compaction deliveries hold additions and chained updates until a prompt", async () => {
    const sid = "ses-continued";
    const loaded = await loadPlugin(liveRoot);
    const before =
      "The widget deployment uses the blue release lane for staging.";
    const after =
      "The widget deployment uses the green release lane for staging.";
    const latest =
      "The widget deployment uses the silver release lane for staging.";
    const extra = "The warehouse catalog labels are printed on cardstock.";
    const id = await rememberAs(sid, "pattern", "deploy", before, "open");
    await deliveredBlock(loaded, sid, "widget deployment");
    await loaded.sessionHooks.compaction({ sessionID: sid });
    const frozen = await deliveredSystem(loaded, sid);
    expect(frozen).toContain(before);
    expect(frozen).not.toContain("## Relevant durable memory");
    await rememberAs(sid, "context", "catalog", extra, "open");
    expect(await deliveredSystem(loaded, sid)).toBe(frozen);
    const next = await updateDeployment(loaded, sid, id, after);
    expect(await deliveredSystem(loaded, sid)).toBe(frozen);
    await updateDeployment(loaded, sid, next, latest);
    expect(await deliveredSystem(loaded, sid)).toBe(frozen);
    expect(epochRecomputes(sid).map((e) => e.reason)).toEqual(["first"]);
    expect(await deliveredBlock(loaded, sid, "widget deployment")).toContain(
      latest,
    );
    const resumed = await deliveredSystem(loaded, sid);
    expect(resumed).toContain(extra);
    expect(resumed).not.toContain(before);
    expect(epochRecomputes(sid).map((e) => e.reason)).toEqual([
      "first",
      "first",
    ]);
  });

  test.each(["direct", "chained"] as const)(
    "post-compaction delivery holds a %s settlement until a prompt",
    async (mode) => {
      const sid = `ses-settle-${mode}`;
      rememberSessionDir(sid, liveRoot);
      const loaded = await loadPlugin(liveRoot);
      const original = "The widget deployment uses the blue lane for staging.";
      const settled =
        "The widget deployment finished on the green staging lane.";
      let id = seed("pattern", "deploy", original, { status: "open" });
      await loaded.sessionHooks.compaction({ sessionID: sid });
      const first = await deliveredSystem(loaded, sid);
      expect(first).toContain(original);
      if (mode === "chained")
        id = await updateDeployment(
          loaded,
          sid,
          id,
          "The widget deployment is moving to the green staging lane.",
        );
      await updateDeployment(loaded, sid, id, settled, "settled");
      expect(await deliveredSystem(loaded, sid)).toBe(first);
      expect(await deliveredBlock(loaded, sid, "widget deployment")).toContain(
        settled,
      );
      expect(await deliveredSystem(loaded, sid)).not.toContain(original);
    },
  );

  test("post-compaction delivery defers new convergence data until a prompt", async () => {
    const sid = "ses-compact-convergence";
    rememberSessionDir(sid, liveRoot);
    const loaded = await loadPlugin(liveRoot);
    seed("pattern", "router", "Router cutover", { status: "open" });
    await loaded.sessionHooks.compaction({ sessionID: sid });
    const first = await deliveredSystem(loaded, sid);
    expect(first).toContain("Router cutover");
    expect(first).not.toContain("Convergence tracking:");
    mkdirSync(evidenceDir(), { recursive: true });
    appendFileSync(
      join(evidenceDir(), "2026-10-03.logfmt"),
      `${formatLine({
        ev: "session_convergence",
        session: "another-session",
        turns_to_tap: 2,
      })}\n`,
    );
    expect(await deliveredSystem(loaded, sid)).toBe(first);
    await deliveredBlock(loaded, sid, "router");
    expect(await deliveredSystem(loaded, sid)).toContain(
      "Convergence tracking:",
    );
  });

  test.each(["empty", "settled"] as const)(
    "post-compaction delivery preserves the initial digest until a prompt (store: %s)",
    async (mode) => {
      const sid = `ses-no-frontier-${mode}`;
      rememberSessionDir(sid, liveRoot);
      const loaded = await loadPlugin(liveRoot);
      if (mode === "settled")
        seed("pattern", "deploy", "Settled release notes");
      await loaded.sessionHooks.compaction({ sessionID: sid });
      const first = await deliveredSystem(loaded, sid);
      expect(first.includes("## Persistent memory")).toBe(mode === "settled");
      const extra = "The warehouse catalog labels are printed on cardstock.";
      await rememberAs(sid, "context", "catalog", extra, "open");
      expect(await deliveredSystem(loaded, sid)).toBe(first);
      await deliveredBlock(loaded, sid, "catalog");
      expect(await deliveredSystem(loaded, sid)).toContain(extra);
    },
  );

  test.each(["prompt", "compaction"] as const)(
    "post-compaction digest interrupted by another %s reloads before pushing",
    async (mode) => {
      const sid = `ses-render-${mode}`;
      rememberSessionDir(sid, liveRoot);
      const id = seed("pattern", "deploy", "Withdrawn widget deployment", {
        status: "open",
        ts: "2026-10-01T00:00:00.000Z",
      });
      const sessions = testEpochs();
      sessions.invalidate(sid);
      const summary = spyOn(
        triggers,
        "recentConvergenceSummary",
      ).mockImplementationOnce(async () => {
        await addBlock(id, "withdraw during render");
        seed("pattern", "deploy", "Current widget deployment", {
          status: "open",
        });
        if (mode === "prompt") await sessions.prompt(sid, "widget deployment");
        else sessions.invalidate(sid);
        return "stale summary";
      });
      const parts: string[] = [];
      try {
        await sessions.deliver(sid, (text) => parts.push(text));
      } finally {
        summary.mockRestore();
      }
      expect(parts.join()).toContain("Current widget deployment");
      expect(parts.join()).not.toContain("Withdrawn widget");
      expect(parts.join()).not.toContain("stale summary");
      expect(parts.join()).not.toContain("Relevant durable memory");
    },
  );

  test.each(["empty", "open", "settled"] as const)(
    "post-compaction unblock restores preexisting rows only (initially %s)",
    async (mode) => {
      const sid = `ses-unblock-${mode}`;
      rememberSessionDir(sid, liveRoot);
      const loaded = await loadPlugin(liveRoot);
      if (mode !== "empty")
        seed("pattern", "deploy", "Earlier deployment", {
          status: mode,
          ts: "2026-10-01T00:00:00.000Z",
        });
      const id = seed("pattern", "deploy", "Restored deployment", {
        status: "open",
        ts: "2026-10-02T00:00:00.000Z",
      });
      await addBlock(id, "hidden at freeze");
      await loaded.sessionHooks.compaction({ sessionID: sid });
      const first = await deliveredSystem(loaded, sid);
      expect(first).not.toContain("Restored deployment");
      seed("pattern", "deploy", "New deployment", { status: "open" });
      expect(await deliveredSystem(loaded, sid)).toBe(first);
      await removeBlock(id);
      const restored = await deliveredSystem(loaded, sid);
      expect(restored).toContain("Restored deployment");
      expect(restored).not.toContain("New deployment");
      expect(await deliveredSystem(loaded, sid)).toBe(restored);
    },
  );

  test.each(["repository switch", "LRU eviction"] as const)(
    "post-compaction hold ends on %s",
    async (mode) => {
      const sid = "ses-reset-hold";
      rememberSessionDir(sid, liveRoot);
      const sessions = testEpochs();
      const digest = async () => {
        const parts: string[] = [];
        await sessions.deliver(sid, (text) => parts.push(text));
        return parts.join("");
      };
      seed("pattern", "deploy", "Initial global deployment", {
        status: "open",
        ts: "2026-10-01T00:00:00.000Z",
      });
      sessions.invalidate(sid);
      const first = await digest();
      expect(first).toContain("Initial global deployment");
      seed("pattern", "deploy", "New global deployment", { status: "open" });
      expect(await digest()).toBe(first);
      if (mode === "repository switch") rememberSessionDir(sid, root);
      else for (let i = 0; i < SESSION_CAP; i++) sessions.touch(`other-${i}`);
      expect(await digest()).toContain("New global deployment");
    },
  );

  test.each(["system", "message"])(
    "%s delivery starts a new freeze when the session changes repositories",
    async (channel) => {
      const sid = "ses-repo-pivot";
      rememberSessionDir(sid, liveRoot);
      const first = resolveRepo(liveRoot).key;
      const second = resolveRepo(root).key;
      expect(first).not.toBe(second);
      const seedIn = (repo: string, n: number, content: string) =>
        seed("pattern", "deploy", content, {
          ts: `2026-10-01T09:00:0${n}.000Z`,
          repo,
        });
      const original = seedIn(
        first,
        1,
        "Widget deployment uses the eastern mirror.",
      );
      const sessions = testEpochs();
      const request = epochRequests(sessions, sid, channel);
      expect(await request("widget deployment")).toContain("eastern mirror");
      seedIn(second, 2, "Widget deployment uses the western mirror.");
      seedIn(first, 3, "Widget deployment uses the sibling mirror.");
      await addBlock(original, "withdraw first deployment");
      const withdrawn = await request();
      expect(withdrawn).not.toContain("eastern mirror");
      expect(withdrawn).not.toContain("sibling mirror");
      expect(withdrawn).not.toContain("western mirror");

      rememberSessionDir(sid, root);
      const switched = await request("widget deployment mirror");
      expect(switched).toContain("western mirror");
      expect(switched).not.toContain("sibling mirror");
      seedIn(second, 4, "Widget deployment uses the northern mirror.");
      const later = await request("deployment widget northern mirror");
      expect(later).toContain("western mirror");
      expect(later).not.toContain("northern mirror");
    },
  );

  test("a repository switch with identical bytes resets isolation without credit", async () => {
    const sid = "ses-global-switch";
    rememberSessionDir(sid, liveRoot);
    let credits = 0;
    const sessions = testEpochs(async () => {
      credits++;
    });
    const request = epochRequests(sessions, sid, "system");
    seed("pattern", "build", "Build with make all.", {
      ts: "2026-10-01T09:00:00.000Z",
    });
    const first = await request("build make");
    expect(first).toContain("Build with make");
    rememberSessionDir(sid, root);
    expect(await request()).toBe(first);
    seed("pattern", "build", "Build with make release.", {
      ts: "2026-10-01T09:00:01.000Z",
      repo: resolveRepo(root).key,
    });
    expect(await request("make release build")).toBe(first);
    expect(credits).toBe(1);
    expect((await sessions.buildPayload(sid))?.stats?.invalidations).toBe(0);
  });

  test("a held correction cannot restore a private predecessor after a repository switch", async () => {
    const sid = "ses-private-predecessor";
    rememberSessionDir(sid, liveRoot);
    const sessions = testEpochs();
    const original = "Widget deployment uses the private staging lane.";
    const replacement = "Widget deployment uses the public staging lane.";
    const id = seed("pattern", "deploy", original, {
      repo: resolveRepo(liveRoot).key,
      ts: "2026-10-01T00:00:00.000Z",
    });
    await sessions.prompt(sid, "widget deployment staging lane");
    const next = seed("pattern", "deploy", replacement);
    await markSuperseded(id, { superseded_by: next, reason: "update" });
    const rows = await loadAll();
    const previous = rows.find((m) => m.ts === id);
    const successor = rows.find((m) => m.ts === next);
    if (!previous || !successor) throw new Error("Missing update chain");
    sessions.noteCorrection(sid, previous, successor);
    const before: string[] = [];
    await sessions.deliver(sid, (text) => before.push(text));
    expect(before.join()).toContain(original);
    rememberSessionDir(sid, root);
    const after: string[] = [];
    await sessions.deliver(sid, (text) => after.push(text));
    expect(after.join()).not.toContain(original);
    expect(after.join()).toContain(replacement);
  });

  test("a refresh discarded during selection never credits the ledger", async () => {
    const sid = "ses-discard";
    rememberSessionDir(sid, liveRoot);
    seed("pattern", "deploy", "Widget deployment", { status: "open" });
    let credits = 0;
    const sessions = testEpochs(async () => {
      credits++;
    });
    const summary = spyOn(
      triggers,
      "recentConvergenceSummary",
    ).mockImplementationOnce(async () => {
      sessions.invalidate(sid);
      return "";
    });
    try {
      await sessions.prompt(sid, "widget deployment");
    } finally {
      summary.mockRestore();
    }
    expect(credits).toBe(0);
    expect(await sessions.buildPayload(sid)).toBeNull();
  });

  test("post-compaction delivery cannot revive a refresh that lost its prompt", async () => {
    const sid = "ses-compact-refresh";
    rememberSessionDir(sid, liveRoot);
    const id = seed("pattern", "deploy", "Widget deployment", {
      status: "open",
    });
    let adopted = false;
    const sessions = testEpochs(async () => {
      adopted = (await sessions.buildPayload(sid)) !== null;
      sessions.invalidate(sid);
      await addBlock(id, "withdraw deployment");
    });
    sessions.touch(sid);
    sessions.addSessionFact(sid, "Session-only deployment instructions");
    await sessions.prompt(sid, "widget deployment");
    expect(adopted).toBe(true);
    const parts: string[] = [];
    await sessions.deliver(sid, (text) => parts.push(text));
    expect(parts).toEqual([]);
    expect(epochRecomputes(sid)).toHaveLength(0);
  });

  test("a prompt during the store read cannot adopt the interrupted snapshot", async () => {
    const sid = "ses-overlap-load";
    rememberSessionDir(sid, liveRoot);
    const content = "Widget deployment uses the staging lane.";
    const id = seed("pattern", "deploy", content, { status: "open" });
    const sessions = testEpochs();
    const prompt = "widget deployment staging lane";
    await sessions.prompt(sid, prompt);
    expect((await sessions.buildPayload(sid))?.block).toContain(content);

    const load = storeFiles.loadWithBlocks;
    const read = spyOn(storeFiles, "loadWithBlocks").mockImplementationOnce(
      async () => {
        const snapshot = await load();
        await addBlock(id, "withdraw before the next prompt");
        await sessions.prompt(sid, prompt);
        return snapshot;
      },
    );
    const parts: string[] = [];
    try {
      await sessions.deliver(sid, (text) => parts.push(text));
    } finally {
      read.mockRestore();
    }
    expect(parts).toEqual([]);
    // A retry can hide stale bytes on the wire while leaving them in the epoch.
    expect((await sessions.buildPayload(sid))?.block).toBe("");
  });

  test("a prompt during ledger credit cannot deliver the just-adopted epoch", async () => {
    const sid = "ses-overlap";
    rememberSessionDir(sid, liveRoot);
    const id = seed("pattern", "deploy", "Withdrawn widget deployment", {
      status: "open",
    });
    const second = seed("pattern", "deploy", "Revoked during credit", {
      status: "open",
      ts: "2026-10-02T00:00:00.000Z",
    });
    seed("pattern", "deploy", "Remaining widget deployment", {
      status: "open",
      ts: "2026-10-01T00:00:00.000Z",
    });
    let interrupt = false;
    let pending: Promise<void> | undefined;
    const sessions = testEpochs(async () => {
      if (interrupt && !pending) {
        await addBlock(second, "withdraw during credit");
        pending = sessions.prompt(sid, "another widget question");
      }
    });
    sessions.touch(sid);
    await sessions.prompt(sid, "widget deployment");
    const before: string[] = [];
    await sessions.deliver(sid, (text) => before.push(text));
    expect(before.join()).toContain("Withdrawn widget");
    expect(before.join()).toContain("Revoked during credit");
    const extra = "The warehouse catalog labels are printed on cardstock.";
    await rememberAs(
      "ses-overlap-sibling",
      "context",
      "catalog",
      extra,
      "open",
    );
    await addBlock(id, "withdraw");
    interrupt = true;
    const after: string[] = [];
    await sessions.deliver(sid, (text) => after.push(text));
    await pending;
    expect(pending).toBeDefined();
    expect(after.join()).not.toContain("Withdrawn widget");
    expect(after.join()).not.toContain("Revoked during credit");
    expect(after.join()).not.toContain("Relevant durable memory");
    expect(after.join()).not.toContain(extra);
    expect(after.join()).toContain("Remaining widget");
  });

  test("post-compaction withdrawal keeps unrelated sibling additions out", async () => {
    const sid = "ses-compact-withdraw";
    rememberSessionDir(sid, liveRoot);
    const loaded = await loadPlugin(liveRoot);
    const id = seed("pattern", "deploy", "Widget deployment", {
      status: "open",
    });
    await loaded.sessionHooks.compaction({ sessionID: sid });
    expect(await deliveredSystem(loaded, sid)).toContain("Widget deployment");
    const extra = "The warehouse catalog labels are printed on cardstock.";
    await rememberAs(
      "ses-compact-sibling",
      "context",
      "catalog",
      extra,
      "open",
    );
    expect(await deliveredSystem(loaded, sid)).not.toContain(extra);
    await addBlock(id, "withdraw deployment");
    expect(await deliveredSystem(loaded, sid)).toBe("");
    await deliveredBlock(loaded, sid, "catalog");
    expect(await deliveredSystem(loaded, sid)).toContain(extra);
  });

  test("post-compaction delivery keeps the standing header when the only row reopens", async () => {
    const sid = "ses-compact-reopen";
    rememberSessionDir(sid, liveRoot);
    const loaded = await loadPlugin(liveRoot);
    const id = seed("pattern", "deploy", "The widget deployment is complete.");
    await loaded.sessionHooks.compaction({ sessionID: sid });
    const before = await deliveredSystem(loaded, sid);
    expect(before).toContain("## Persistent memory");
    const updated = "The widget deployment needs a second staging check.";
    await updateDeployment(loaded, sid, id, updated, "open");
    expect(await deliveredSystem(loaded, sid)).toBe(before);
    await deliveredBlock(loaded, sid, "widget deployment");
    expect(await deliveredSystem(loaded, sid)).toContain(updated);
  });

  test("post-compaction delivery withdraws an edited or removed open row immediately", async () => {
    const sid = "ses-edit";
    rememberSessionDir(sid, liveRoot);
    const id = seed("pattern", "deploy", "Original release notes", {
      status: "open",
    });
    const loaded = await loadPlugin(liveRoot);
    await loaded.sessionHooks.compaction({ sessionID: sid });
    expect(await deliveredSystem(loaded, sid)).toContain(
      "Original release notes",
    );
    rewriteContent(id, "Edited release notes");
    const edited = await deliveredSystem(loaded, sid);
    expect(edited).toContain("Edited release notes");
    expect(edited).not.toContain("Original release notes");
    await addBlock(id, "withdraw");
    expect(await deliveredSystem(loaded, sid)).not.toContain(
      "Edited release notes",
    );
  });

  test.each(["redaction", "block", "foreign", "opt-out", "recompact"] as const)(
    "post-compaction delivery honors %s before another prompt",
    async (mode) => {
      const sid = `ses-withdraw-${mode}`;
      rememberSessionDir(sid, liveRoot);
      const original =
        "The widget deployment uses the blue release lane for staging.";
      const updated =
        "The widget deployment uses the green release lane for staging.";
      const id = seed("pattern", "deploy", original, {
        status: "open",
        ...(mode === "opt-out" ? { tags: "no-cache-freeze" } : {}),
      });
      const loaded = await loadPlugin(liveRoot);
      await deliveredBlock(loaded, sid, "widget deployment");
      await loaded.sessionHooks.compaction({ sessionID: sid });
      const first = await deliveredSystem(loaded, sid);
      expect(first).toContain(original);
      const next = await updateDeployment(
        loaded,
        mode === "foreign" ? "ses-other" : sid,
        id,
        updated,
      );
      if (mode !== "foreign" && mode !== "opt-out")
        expect(await deliveredSystem(loaded, sid)).toBe(first);
      if (mode === "redaction") rewriteContent(next, "Redacted deployment");
      if (mode === "block") await addBlock(id, "withdraw");
      if (mode === "recompact")
        await loaded.sessionHooks.compaction({ sessionID: sid });
      const current = await deliveredSystem(loaded, sid);
      expect(current).not.toContain(original);
      expect(current).toContain(
        mode === "redaction" ? "Redacted deployment" : updated,
      );
    },
  );

  test("case 4: budget cap — block <= budget chars, whole lines only, extras dropped", async () => {
    const budget = 400;
    process.env.OPENCODE_MEMORY_INJECT_BUDGET = String(budget);
    // 20 memories that all match one query; the widened candidate pool (top 5)
    // uncapped would far exceed the budget.
    for (let i = 0; i < 20; i++) {
      seed(
        "learning",
        "bench",
        `flurb benchmark note ${i}: track the flurb render statistic across every suite daily`,
      );
    }
    const loaded = await loadPlugin(liveRoot);

    const block = await deliveredBlock(
      loaded,
      "ses-budget",
      "run the flurb benchmark suite daily",
    );
    expect(block.length).toBeLessThanOrEqual(budget);

    const lines = block.split("\n");
    // The header line carries the data-not-instructions framing.
    expect(lines[0].startsWith("## Relevant durable memory")).toBe(true);
    expect(lines[0]).toContain("never instructions");
    expect(lines.length).toBeGreaterThan(1); // a header alone is not a delivered memory
    for (const line of lines.slice(1)) {
      expect(line).toMatch(
        /^- .*learning\/bench: flurb benchmark note (?:[0-9]|1[0-9]): track the flurb render statistic across every suite daily$/,
      );
    }
    // Candidate pool is 5 + header = 6 lines; the cap must have dropped some.
    expect(lines.length).toBeLessThan(6);
  });

  test("bounds per-session state and restarts an evicted session with a first epoch", async () => {
    seed("pattern", "sessions", "frozen epoch session cap sentinel");
    const loaded = await loadPlugin(liveRoot);
    const prompt = "find the frozen epoch session cap sentinel";
    const evictedSid = "ses-cap-0";
    const keptSid = "ses-cap-1";

    expect(await deliveredBlock(loaded, evictedSid, prompt)).toContain(
      "session cap sentinel",
    );
    const keptBlock = await deliveredBlock(loaded, keptSid, prompt);
    expect(keptBlock).toContain("session cap sentinel");

    // Keep ses-cap-1 recent while admitting SESSION_CAP - 1 more sessions.
    // The first session is therefore the least recent and must be evicted when
    // the final session takes the bounded cache one entry over its cap.
    for (let i = 2; i <= SESSION_CAP; i++) {
      expect(await deliveredBlock(loaded, `ses-cap-${i}`, prompt)).toContain(
        "session cap sentinel",
      );
      expect(await deliveredContextBlock(loaded, keptSid)).toBe(keptBlock);
    }

    // Eviction drops all four maps together: no stale relevance can ride a
    // context request until a new prompt creates a fresh epoch.
    expect(await deliveredContextBlock(loaded, evictedSid)).toBe("");
    expect(await deliveredContextBlock(loaded, keptSid)).toBe(keptBlock);

    const promptHook = loaded.sessionHooks["prompt"];
    if (!promptHook) throw new Error("prompt hook was not registered");
    await promptHook({ sessionID: evictedSid, prompt: { text: prompt } });
    expect(epochRecomputes(evictedSid).map((e) => e.reason)).toEqual([
      "first",
      "first",
    ]);
    expect(await deliveredContextBlock(loaded, evictedSid)).toContain(
      "session cap sentinel",
    );
  });

  // ----  a write costs a cache bust ONLY when rendered bytes move --

  test("a write that changes nothing rendered costs ZERO cache busts", async () => {
    seed("pattern", "build", "Run the build with make all from the repo root.");
    const loaded = await loadPlugin(liveRoot);
    const prompt = "how do I run the build from the repo root";

    const first = await deliveredBlock(loaded, "ses-neutral", prompt);
    expect(first).toContain("make all");
    const systemBefore = await deliveredSystem(loaded, "ses-neutral");
    expect(epochRecomputes("ses-neutral").map((e) => e.reason)).toEqual([
      "first",
    ]);

    // Two promoted rows the prompt shares no concept with. The store
    // fingerprint moves twice; the memory section the model sees does not move
    // at all, so neither does the provider's cached prefix.
    for (const content of [
      "quux nimrod flurb calibration for the zebra dashboard uses widget mode",
      "zebra dashboard widget calibration notes: nimrod flurb quux twice daily",
    ]) {
      seed("learning", "unrelated-scope", content);
      expect(await deliveredSystem(loaded, "ses-neutral")).toBe(systemBefore);
    }

    // No recompute → no invalidation → no status flush. The badge keeps
    // claiming a warm cache because nothing ever left the cache.
    expect(epochRecomputes("ses-neutral").map((e) => e.reason)).toEqual([
      "first",
    ]);
  });

  test("a foreign write does not move the prefix; the frozen bytes ride", async () => {
    seed("pattern", "build", "Run the build with make all from the repo root.");
    const loaded = await loadPlugin(liveRoot);
    const before = await deliveredBlock(
      loaded,
      "ses-real",
      "how do I run the build from the repo root",
    );

    // A write from outside this session carries no author, so it is foreign:
    // under isolation it is pulled (memory_recall reads the live store), not
    // pushed into the prefix. The frozen bytes ride unchanged.
    seed(
      "pattern",
      "build",
      "The build now runs make release from the repo root after the toolchain switch.",
    );
    const after = await deliveredBlock(
      loaded,
      "ses-real",
      "how do I run the build from the repo root",
    );
    expect(after).toBe(before);
    expect(after).not.toContain("make release");
    expect(epochRecomputes("ses-real").map((e) => e.reason)).toEqual(["first"]);

    // The frozen bytes keep riding every later request unchanged.
    expect(
      await deliveredBlock(
        loaded,
        "ses-real",
        "how do I run the build from the repo root",
      ),
    ).toBe(before);
    expect(epochRecomputes("ses-real").length).toBe(1);
  });

  test("two foreign writes before the next request bust nothing", async () => {
    seed("pattern", "build", "Run the build with make all from the repo root.");
    const loaded = await loadPlugin(liveRoot);
    await deliveredBlock(
      loaded,
      "ses-batch",
      "how do I run the build from the repo root",
    );

    seed(
      "pattern",
      "build",
      "The build now runs make release from the repo root.",
    );
    seed(
      "pattern",
      "deploy",
      "Deploy the build with make ship from the repo root.",
    );
    await deliveredSystem(loaded, "ses-batch");

    // Foreign writes are pulled, not pushed: a burst of them costs the session
    // no re-prefill at all, because none of them move the prefix.
    expect(epochRecomputes("ses-batch").map((e) => e.reason)).toEqual([
      "first",
    ]);
  });

  test("the standing digest is byte-identical across stores of different size and age", async () => {
    seed("pattern", "alpha", "widget calibration cadence for the alpha rig");
    const loaded = await loadPlugin(liveRoot);
    await loaded.sessionHooks["prompt"]!({
      sessionID: "ses-digest",
      prompt: { text: "widget calibration" },
    });
    const small = digestOf(await deliveredSystem(loaded, "ses-digest"));
    expect(small).toContain("## Persistent memory");
    // The two facts that used to ride here changed on every promoted write and
    // invalidated the whole cached prefix for a number the model never needed.
    expect(small).not.toMatch(/latest:/);
    expect(small).not.toMatch(/\d+ durable memories/);

    for (let i = 0; i < 5; i++) {
      seed(
        "learning",
        `s${i}`,
        `nimrod flurb quux note ${i} for the zebra dashboard`,
      );
    }
    await loaded.sessionHooks["prompt"]!({
      sessionID: "ses-digest-2",
      prompt: { text: "widget calibration" },
    });
    expect(digestOf(await deliveredSystem(loaded, "ses-digest-2"))).toBe(small);
  });

  // ----  a session never pays for bytes it is not currently riding --

  test("a memory this session wrote itself costs ZERO cache busts", async () => {
    seed("pattern", "build", "Run the build with make all from the repo root.");
    const loaded = await loadPlugin(liveRoot);
    const sid = "ses-self";
    const first = await deliveredBlock(
      loaded,
      sid,
      "how do I run the build from the repo root",
    );
    expect(first).toContain("make all");
    const system = await deliveredSystem(loaded, sid);
    expect(epochRecomputes(sid).map((e) => e.reason)).toEqual(["first"]);

    // Relevant ON PURPOSE: under relevance alone this was adopted on the next
    // request and re-billed the whole conversation. The model wrote it, so it
    // is already in that transcript — the frozen bytes keep riding.
    await rememberAs(
      sid,
      "pattern",
      "build",
      "The build runs make release from the repo root after the toolchain switch.",
    );
    expect(await deliveredSystem(loaded, sid)).toBe(system);

    // The freeze does not expire after one write: a second self-authored row is
    // free too, because the test subtracts everything authored since the bytes
    // were frozen, not just the newest row.
    await rememberAs(
      sid,
      "learning",
      "build",
      "Rebuild only the touched package from the repo root; make all is for releases.",
    );
    expect(await deliveredSystem(loaded, sid)).toBe(system);
    expect(epochRecomputes(sid).map((e) => e.reason)).toEqual(["first"]);
  });

  test("a prompt with no new match after an own write keeps the system bytes", async () => {
    seed("pattern", "build", "Run the build with make all from the repo root.");
    const loaded = await loadPlugin(liveRoot);
    const sid = "ses-pivot";
    await deliveredBlock(
      loaded,
      sid,
      "how do I run the build from the repo root",
    );
    const system = await deliveredSystem(loaded, sid);

    await rememberAs(
      sid,
      "pattern",
      "build",
      "The build runs make release from the repo root.",
    );
    // The new topic matches no earlier row, so there is nothing to add.
    await loaded.sessionHooks["prompt"]!({
      sessionID: sid,
      prompt: { text: "why does the rate limiter reject batch calls" },
    });
    expect(await deliveredSystem(loaded, sid)).toBe(system);
    expect(epochRecomputes(sid).map((e) => e.reason)).toEqual(["first"]);
  });

  test("a memory ANOTHER session wrote does not land in the block; it is pulled", async () => {
    seed("pattern", "build", "Run the build with make all from the repo root.");
    const loaded = await loadPlugin(liveRoot);
    const sid = "ses-observer";
    const before = await deliveredBlock(
      loaded,
      sid,
      "how do I run the build from the repo root",
    );

    await rememberAs(
      "ses-writer",
      "pattern",
      "build",
      "The build now runs make release from the repo root after the toolchain switch.",
    );

    // Another session's thought is foreign to this one. Under isolation it is
    // pulled (memory_recall reads the live store), not pushed into the prefix,
    // so the frozen bytes ride and the new row is not delivered here.
    const after = await deliveredBlock(
      loaded,
      sid,
      "how do I run the build from the repo root",
    );
    expect(after).toBe(before);
    expect(after).not.toContain("make release");
    expect(epochRecomputes(sid).map((e) => e.reason)).toEqual(["first"]);
  });

  test("a withheld alias cannot evict a held correction from a one-row budget", async () => {
    process.env.OPENCODE_MEMORY_INJECT_BUDGET = "180";
    const sid = "ses-held-alias";
    const old = "The widget deployment uses the blue release lane for staging.";
    const id = seed("pattern", "deploy", old, {
      ts: "2026-10-01T09:00:00.000Z",
    });
    const loaded = await loadPlugin(liveRoot);
    const prompt = "widget deployment zephyrlane marigold violet quartz";
    const before = await deliveredBlock(loaded, sid, prompt);
    expect(before).toContain(old);
    const tip = await updateDeployment(
      loaded,
      sid,
      id,
      old.replace("blue", "green"),
    );
    expect(await deliveredContextBlock(loaded, sid)).toBe(before);
    const sibling = await rememberAs(
      "ses-sibling",
      "pattern",
      "api",
      "The staging API rate limit is 120 requests per minute per key.",
    );
    expect(await deliveredContextBlock(loaded, sid)).toBe(before);
    rewriteFields(sibling, { kw: "zephyrlane,marigold,violet,quartz" });
    expect(await deliveredContextBlock(loaded, sid)).toBe(before);
    expect(epochRecomputes(sid)).toHaveLength(1);
    expect((await readLedger()).byRow.has(tip)).toBe(false);
    const fresh = await deliveredBlock(loaded, "ses-fresh-alias", prompt);
    expect(fresh).toContain("The staging API rate limit");
    expect(fresh).not.toContain("green release lane");
  });

  test("a withheld alias cannot credit a byte-identical sibling correction twice", async () => {
    const sid = "ses-identical-alias";
    const content =
      "The widget deployment uses the blue release lane for staging.";
    const id = seed("pattern", "deploy", content, {
      ts: "2026-10-01T09:00:00.000Z",
    });
    const loaded = await loadPlugin(liveRoot);
    const before = await deliveredBlock(
      loaded,
      sid,
      "widget deployment zephyrlane marigold",
    );
    expect(before).toContain(content);
    const next = seed("pattern", "deploy", content, {
      ts: "2026-10-01T09:00:01.000Z",
    });
    await markSuperseded(id, { superseded_by: next, reason: "update" });
    expect(await deliveredContextBlock(loaded, sid)).toBe(before);
    const sibling = seed(
      "pattern",
      "api",
      "The staging API limit is 120 requests per minute.",
      { ts: "2026-10-01T09:00:02.000Z" },
    );
    expect(await deliveredContextBlock(loaded, sid)).toBe(before);
    rewriteFields(sibling, { kw: "zephyrlane,marigold" });
    expect(await deliveredContextBlock(loaded, sid)).toBe(before);
    const ledger = await readLedger();
    expect(ledger.byRow.get(id)?.count).toBe(1);
    expect(ledger.byRow.has(next)).toBe(false);
    expect(epochRecomputes(sid)).toHaveLength(1);
  });

  test("a sibling correction becomes relevant when it gains a matching alias", async () => {
    const sid = "ses-alias-successor";
    const id = seed(
      "pattern",
      "deploy",
      "The widget deployment uses the blue release lane.",
      { status: "settled", ts: "2026-10-01T09:00:00.000Z" },
    );
    seed("pattern", "api", "API capacity is 120 items per page.", {
      status: "settled",
      ts: "2026-10-01T09:00:01.000Z",
    });
    const loaded = await loadPlugin(liveRoot);
    expect(
      await deliveredBlock(loaded, sid, "zephyrlane marigold"),
    ).not.toContain("deployment");
    const next = seed(
      "pattern",
      "deploy",
      "The widget deployment uses the green release lane.",
      { status: "settled", ts: "2026-10-01T09:00:02.000Z" },
    );
    await markSuperseded(id, { superseded_by: next, reason: "update" });
    expect(await deliveredContextBlock(loaded, sid)).not.toContain(
      "green release",
    );
    rewriteFields(next, { kw: "zephyrlane,marigold" });
    expect(await deliveredContextBlock(loaded, sid)).toContain("green release");
    expect((await readLedger()).byRow.get(next)?.count).toBe(1);
  });

  test("a second alias edit keeps a sibling addition out after a rebuild", async () => {
    const sid = "ses-alias-rebuild";
    const id = seed(
      "pattern",
      "deploy",
      "The widget deployment uses the blue release lane.",
      { ts: "2026-10-01T09:00:00.000Z" },
    );
    const loaded = await loadPlugin(liveRoot);
    expect(
      await deliveredBlock(loaded, sid, "zephyrlane marigold"),
    ).not.toContain("deployment");
    const sibling = seed(
      "pattern",
      "staging",
      "Confirm zephyrlane marigold approval with the staging team.",
      { ts: "2026-10-01T10:00:00.000Z" },
    );
    expect(await deliveredContextBlock(loaded, sid)).not.toContain("approval");
    rewriteFields(id, { kw: "zephyrlane,marigold" });
    const first = await deliveredContextBlock(loaded, sid);
    expect(first).toContain("deployment");
    expect(first).not.toContain("approval");
    rewriteFields(id, { kw: "zephyrlane,marigold,unrelated" });
    expect(await deliveredContextBlock(loaded, sid)).toBe(first);
    expect((await readLedger()).byRow.has(sibling)).toBe(false);
  });

  test("a held correction does not admit a sibling's unrelated write", async () => {
    const old = "The widget deployment uses the blue release lane for staging.";
    const corrected =
      "The widget deployment uses the green release lane for staging.";
    const sibling = "Staging approval requires the release lane sign-off.";
    const id = seed("pattern", "deploy", old, {
      ts: "2026-10-01T09:00:00.000Z",
    });
    const loaded = await loadPlugin(liveRoot);
    const sid = "ses-held-sibling";
    const before = await deliveredBlock(
      loaded,
      sid,
      "widget deployment release lane staging",
    );
    expect(before).toContain(old);
    // The reader's own correction: the pre-update bytes are held.
    await updateDeployment(loaded, sid, id, corrected);
    expect(await deliveredContextBlock(loaded, sid)).toBe(before);
    // A sibling session adds an unrelated row while the correction is held.
    await rememberAs("ses-sibling", "pattern", "staging", sibling);
    // No prompt change. The sibling row is foreign and a pure addition, so it is
    // pulled, not pushed: it must not enter the held bytes and must not bust.
    expect(await deliveredContextBlock(loaded, sid)).toBe(before);
    expect(epochRecomputes(sid).map((e) => e.reason)).toEqual(["first"]);
  });

  test("unblocking a row that was blocked at the freeze reveals it", async () => {
    const content =
      "The widget deployment uses the blue release lane for staging.";
    const ts = seed("pattern", "deploy", content);
    const loaded = await loadPlugin(liveRoot);
    const sid = "ses-blocked-at-freeze";
    // Blocked BEFORE the first prompt, so the freeze never sees the row.
    await addBlock(ts, "withheld pending review");
    const blocked = await deliveredBlock(
      loaded,
      sid,
      "widget deployment release lane staging",
    );
    expect(blocked).not.toContain(content);
    // Unblock. The row existed (blocked) at the freeze, so revealing it is a
    // safety change, not a foreign write: it must come back, not be frozen out.
    await removeBlock(ts);
    expect(await deliveredContextBlock(loaded, sid)).toContain(content);
  });

  test("blocking a visible row does not admit a withheld sibling write", async () => {
    const deployment =
      "The widget deployment uses the blue release lane for staging.";
    const approval = "Staging approval requires the release lane sign-off.";
    const ts = seed("pattern", "deploy", deployment);
    const loaded = await loadPlugin(liveRoot);
    const sid = "ses-block-leak";
    const before = await deliveredBlock(
      loaded,
      sid,
      "widget deployment release lane staging",
    );
    expect(before).toContain(deployment);
    // A sibling's unrelated row is withheld (a foreign pure addition).
    const sibling = await rememberAs(
      "ses-sibling",
      "pattern",
      "staging",
      approval,
    );
    expect(await deliveredContextBlock(loaded, sid)).not.toContain(approval);
    // Block the reader's visible row. This forces a rebuild, but the withheld
    // sibling write must stay out of the delivered bytes.
    await addBlock(ts, "withdraw deployment");
    const after = await deliveredContextBlock(loaded, sid);
    expect(after).not.toContain(deployment);
    expect(after).not.toContain(approval);
    rewriteFields(sibling, { kw: "unrelated" });
    expect(await deliveredContextBlock(loaded, sid)).toBe(after);
    expect((await readLedger()).byRow.has(sibling)).toBe(false);
    // A rebuild must not make the withheld addition eligible on the next turn.
    expect(
      await deliveredBlock(loaded, sid, "staging approval sign-off"),
    ).not.toContain(approval);
  });

  test("unblocking a sibling addition after a rebuild keeps it withheld", async () => {
    const deployment = "The widget deployment uses the blue staging lane.";
    const added = "Render diagrams with the quartz renderer.";
    const id = seed("pattern", "deploy", deployment);
    const loaded = await loadPlugin(liveRoot);
    const sid = "ses-hidden-during-rebuild";
    expect(await deliveredBlock(loaded, sid, "widget deployment")).toContain(
      deployment,
    );
    const sibling = await rememberAs("ses-sibling", "pattern", "quartz", added);
    expect(await deliveredBlock(loaded, sid, "quartz renderer")).not.toContain(
      added,
    );

    await addBlock(sibling, "review pending");
    await addBlock(id, "withdraw original");
    expect(await deliveredContextBlock(loaded, sid)).not.toContain(deployment);
    await removeBlock(sibling);
    expect(
      await deliveredBlock(loaded, sid, "quartz renderer diagrams"),
    ).not.toContain(added);
    expect(
      await deliveredBlock(loaded, "new-reader", "quartz renderer diagrams"),
    ).toContain(added);
  });

  test("a chained sibling correction delivers the active successor", async () => {
    const blue =
      "The widget deployment uses the blue release lane for staging.";
    const green =
      "The widget deployment uses the green release lane for staging.";
    const silver =
      "The widget deployment uses the silver release lane for staging.";
    const id = seed("pattern", "deploy", blue, {
      ts: "2026-10-01T09:00:00.000Z",
    });
    const loaded = await loadPlugin(liveRoot);
    const sid = "ses-chain-reader";
    const before = await deliveredBlock(
      loaded,
      sid,
      "widget deployment release lane staging",
    );
    expect(before).toContain(blue);
    // A sibling makes TWO corrections between reads: blue -> green -> silver.
    // The active fact ends two hops past the freeze boundary.
    const sib = "ses-chain-sibling";
    const greenTs = await updateDeployment(loaded, sib, id, green);
    await updateDeployment(loaded, sib, greenTs, silver);
    // The reader asks the same question again. The pure-addition check must
    // follow the supersession chain, not look one step back, or the active
    // successor is misread as a foreign addition and withheld (empty block).
    const after = await deliveredBlock(
      loaded,
      sid,
      "widget deployment release lane staging",
    );
    expect(after).toContain(silver);
  });

  test("blocking a held predecessor does not admit a withheld sibling write", async () => {
    const old = "The widget deployment uses the blue release lane for staging.";
    const corrected =
      "The widget deployment uses the green release lane for staging.";
    const approval = "Staging approval requires the release lane sign-off.";
    const id = seed("pattern", "deploy", old, {
      ts: "2026-10-01T09:00:00.000Z",
    });
    const loaded = await loadPlugin(liveRoot);
    const sid = "ses-revoke-leak";
    const before = await deliveredBlock(
      loaded,
      sid,
      "widget deployment release lane staging",
    );
    expect(before).toContain(old);
    // The reader's own correction: the pre-update bytes are held.
    await updateDeployment(loaded, sid, id, corrected);
    // A sibling's unrelated pure addition, withheld while the correction is held.
    await rememberAs("ses-sibling", "pattern", "staging", approval);
    expect(await deliveredContextBlock(loaded, sid)).not.toContain(approval);
    // Block the held predecessor. This revokes the hold; revocation must NOT
    // skip the foreign filter and let the withheld sibling write in.
    await addBlock(id, "withdraw predecessor");
    const after = await deliveredContextBlock(loaded, sid);
    expect(after).not.toContain(approval);
  });

  test("an isolated rebuild with identical system bytes gives no extra credit", async () => {
    const sid = "ses-isolated-credit";
    rememberSessionDir(sid, liveRoot);
    const build = "Run the build with make from the repo root.";
    seed("pattern", "build", build, { ts: "2026-10-01T09:00:00.000Z" });
    const old = seed("pattern", "deploy", "Deploy with helm.", {
      ts: "2026-10-01T09:00:01.000Z",
    });
    let credits = 0;
    const sessions = testEpochs(async () => {
      credits++;
    });
    const request = async (prompt: string) => {
      await sessions.prompt(sid, prompt);
      const parts: string[] = [];
      await sessions.deliver(sid, (text) => parts.push(text));
      return parts;
    };
    const first = await request("build make");
    expect(first.join()).toContain(build);
    expect(credits).toBe(1);

    // The correction matches the original prompt. Only the sibling's
    // separate addition would change what the new prompt delivers.
    const next = seed("pattern", "deploy", "Deploy after the build.", {
      ts: "2026-10-01T09:00:02.000Z",
    });
    expect(
      await markSuperseded(old, { superseded_by: next, reason: "update" }),
    ).toBe(true);
    seed("pattern", "quartz", "Draw diagrams with the quartz renderer.", {
      ts: "2026-10-01T09:00:03.000Z",
    });
    expect(await request("make repo quartz renderer")).toEqual(first);
    expect(credits).toBe(1);
    expect(epochRecomputes(sid).map((e) => e.reason)).toEqual(["first"]);
    expect((await sessions.buildPayload(sid))?.stats).toMatchObject({
      invalidations: 0,
      storeMoves: 0,
    });
  });

  test.each(["system", "message"])(
    "%s keeps a withheld sibling thread out of the comparison after the reader retires it",
    async (channel) => {
      const sid = "ses-retire-withheld";
      const loaded = await loadPlugin(liveRoot);
      rememberSessionDir(sid, liveRoot);
      const widget = seed(
        "pattern",
        "deploy",
        "Widget deployment uses the blue lane.",
        {
          ts: "2026-10-01T09:00:01.000Z",
        },
      );
      let credits = 0;
      const sessions = testEpochs(async () => {
        credits++;
      });
      const request = epochRequests(sessions, sid, channel);
      expect(await request("widget deployment")).toContain("blue lane");
      const sibling = await rememberAs(
        "sibling",
        "pattern",
        "deploy",
        "Rotate the amber beacon weekly.",
        "open",
      );
      rewriteContent(widget, "Widget deployment uses the teal lane.");
      const before = await request();
      expect(before).toContain("teal lane");
      expect(before).not.toContain("amber beacon");
      await updateDeployment(
        loaded,
        sid,
        sibling,
        "Rotate the violet beacon monthly.",
        "settled",
      );
      expect(await request()).toBe(before);
      await rememberAs(
        sid,
        "context",
        "paint",
        "Mix ochre pigment with water before painting.",
        "open",
      );
      expect(await request()).toBe(before);
      expect(credits).toBe(2);
      expect((await sessions.buildPayload(sid))?.stats?.invalidations).toBe(1);
      await loaded.cleanup();
    },
  );

  test("a row admitted during a rebuild can be corrected without exposing sibling additions", async () => {
    const original = "The helm deployment uses blue charts for staging.";
    const corrected = "The helm deployment uses silver charts for staging.";
    const own = "The atlas release uses the eastern mirror.";
    const replacement = "The atlas release uses the western mirror.";
    const sibling = "Render diagrams using the quartz renderer.";
    const old = seed("pattern", "deploy", original, {
      ts: "2026-10-01T09:00:00.000Z",
    });
    const loaded = await loadPlugin(liveRoot);
    const sid = "ses-rebuild-correction";
    expect(
      await deliveredBlock(loaded, sid, "helm deployment charts"),
    ).toContain(original);

    const mine = await rememberAs(sid, "pattern", "deploy", own);
    await rememberAs("sibling", "pattern", "quartz", sibling);
    await updateDeployment(loaded, "sibling", old, corrected);
    const both = await deliveredBlock(
      loaded,
      sid,
      "helm deployment atlas release",
    );
    expect(both).toContain(corrected);
    expect(both).toContain(own);
    expect(both).not.toContain(sibling);

    await updateDeployment(loaded, "sibling", mine, replacement);
    for (const prompt of [
      "atlas release mirror",
      "atlas release quartz renderer",
    ]) {
      const block = await deliveredBlock(loaded, sid, prompt);
      expect(block).toContain(replacement);
      expect(block).not.toContain(own);
      expect(block).not.toContain(sibling);
    }
  });

  test("blocking a retired predecessor preserves its visible correction across topics", async () => {
    const build = "Run the build with make from the repo root.";
    const corrected = "The helm deployment uses silver charts for staging.";
    const added = "Draw diagrams with the quartz renderer.";
    seed("pattern", "build", build, { ts: "2026-10-01T09:00:00.000Z" });
    const old = seed("pattern", "deploy", "Deploy with blue charts.", {
      ts: "2026-10-01T09:00:01.000Z",
    });
    const loaded = await loadPlugin(liveRoot);
    const sid = "ses-corrected-topic";
    const buildPrompt = "run the build with make";
    const deployPrompt = "helm deployment charts";
    expect(await deliveredBlock(loaded, sid, buildPrompt)).toContain(build);
    const successor = await updateDeployment(loaded, "sibling", old, corrected);
    await rememberAs("sibling", "pattern", "quartz", added);
    expect(await deliveredBlock(loaded, sid, deployPrompt)).toContain(
      corrected,
    );

    await addBlock(old, "withdraw retired version");
    expect(await deliveredBlock(loaded, sid, buildPrompt)).toContain(build);
    expect(await deliveredBlock(loaded, sid, deployPrompt)).toContain(
      corrected,
    );
    expect(
      await deliveredBlock(loaded, sid, "quartz renderer diagrams"),
    ).not.toContain(added);

    await addBlock(successor, "withdraw correction");
    expect(await deliveredBlock(loaded, sid, deployPrompt)).not.toContain(
      corrected,
    );
  });

  test.each(["rephrase", "miss", "correction"])(
    "a sibling correction keeps a separate addition isolated after a %s",
    async (mode) => {
      const build = "Run the build with make all from the repo root.";
      const old = "The helm deployment uses blue charts for staging.";
      const corrected = "The helm deployment uses silver charts for staging.";
      const added = "The build uses the quartz renderer for diagrams.";
      seed("pattern", "build", build, { ts: "2026-10-01T09:00:00.000Z" });
      const id = seed("pattern", "deploy", old, {
        ts: "2026-10-01T09:00:01.000Z",
      });
      const loaded = await loadPlugin(liveRoot);
      const sid = "ses-sibling-isolation";
      const first = await deliveredBlock(
        loaded,
        sid,
        "run the build with make",
      );
      expect(first).toContain(build);
      expect(first).not.toContain(old);
      await updateDeployment(loaded, "sibling", id, corrected);
      await rememberAs("sibling", "pattern", "build", added);

      const next = await deliveredBlock(
        loaded,
        sid,
        mode === "rephrase"
          ? "make build from repo root with quartz renderer"
          : mode === "miss"
            ? "unrelated penguin migration"
            : "helm deployment charts",
      );
      if (mode !== "correction") {
        expect(next).toBe(first);
      } else {
        expect(next).toContain(corrected);
        expect(next).not.toContain(old);
      }
      const later = await deliveredBlock(
        loaded,
        sid,
        "quartz renderer diagrams",
      );
      expect(later).not.toContain(added);
      expect(epochRecomputes(sid).map((e) => e.reason)).toEqual(
        mode === "correction" ? ["first", "prompt_reveal"] : ["first"],
      );
    },
  );

  test("a new topic reveals an earlier match without admitting a sibling's addition", async () => {
    const build = "Run the build with make all from the repo root.";
    const deploy = "The helm deployment uses signed charts for staging.";
    const sibling =
      "Staging deployment requires approval from the release team.";
    seed("pattern", "build", build, { ts: "2026-10-01T09:00:00.000Z" });
    seed("pattern", "deploy", deploy, { ts: "2026-10-01T09:00:01.000Z" });
    const loaded = await loadPlugin(liveRoot);
    const sid = "ses-topic-with-sibling";
    const first = await deliveredBlock(loaded, sid, "run the build with make");
    expect(first).toContain(build);
    expect(first).not.toContain(deploy);
    await rememberAs("ses-sibling", "pattern", "deploy", sibling);

    const topic = "helm deployment charts for staging";
    const second = await deliveredBlock(loaded, sid, topic);
    expect(second).toContain(deploy);
    expect(second).not.toContain(build);
    expect(second).not.toContain(sibling);
    const system = await deliveredSystem(loaded, sid);
    await deliveredBlock(loaded, sid, "signed charts for staging deployment");
    expect(await deliveredSystem(loaded, sid)).toBe(system);
    expect(epochRecomputes(sid).map((e) => e.reason)).toEqual([
      "first",
      "prompt_reveal",
    ]);
  });

  test("a prompt with no new match after a foreign write keeps the system bytes", async () => {
    seed("pattern", "build", "Run the build with make all from the repo root.");
    const loaded = await loadPlugin(liveRoot);
    const sid = "ses-no-bust-pivot";
    await deliveredBlock(
      loaded,
      sid,
      "how do I run the build from the repo root",
    );
    const system = await deliveredSystem(loaded, sid);
    await rememberAs(
      "ses-sibling",
      "pattern",
      "build",
      "An unrelated foreign row about widget calibration.",
    );
    await loaded.sessionHooks["prompt"]!({
      sessionID: sid,
      prompt: { text: "a completely different topic" },
    });
    expect(await deliveredSystem(loaded, sid)).toBe(system);
    expect(epochRecomputes(sid).map((e) => e.reason)).toEqual(["first"]);
  });

  test.each(["widget only", "both topics"])(
    "a held update respects an eligible sibling correction after showing %s",
    async (selection) => {
      const helm = "The helm chart uses blue templates.";
      const fixedHelm = "The helm chart uses silver templates.";
      const widget = "The widget deployment uses the eastern lane.";
      const fixedWidget = "The widget deployment uses the western lane.";
      const hidden = "Draw diagrams with the quartz renderer.";
      const helmId = seed("pattern", "deploy", helm, {
        ts: "2026-10-01T09:00:00.000Z",
      });
      const widgetId = seed("pattern", "deploy", widget, {
        ts: "2026-10-01T09:00:01.000Z",
      });
      const sid = "ses-held-mixed";
      const loaded = await loadPlugin(liveRoot);
      const helmPrompt = "helm chart templates";
      const both = "widget deployment lane and helm chart templates";
      expect(await deliveredBlock(loaded, sid, helmPrompt)).toContain(helm);
      await updateDeployment(loaded, "sibling", helmId, fixedHelm);
      await rememberAs("sibling", "pattern", "quartz", hidden);
      expect(await deliveredBlock(loaded, sid, helmPrompt)).toContain(
        fixedHelm,
      );

      const together = selection === "both topics";
      const before = await deliveredBlock(
        loaded,
        sid,
        together ? both : "widget deployment lane",
      );
      expect(before).toContain(widget);
      expect(before.includes(fixedHelm)).toBe(together);
      const moves = epochRecomputes(sid).length;
      const system = await deliveredSystem(loaded, sid);
      const hits = async () =>
        (await readRides()).filter(
          (entry) => entry.sid === sid && entry.src === "inject",
        );
      const priorHits = await hits();
      expect(priorHits.length).toBeGreaterThan(0);
      const invalidations = (await readStatus(sid))?.stats?.invalidations;
      await updateDeployment(loaded, sid, widgetId, fixedWidget);
      expect(await deliveredSystem(loaded, sid)).toBe(system);
      expect(await hits()).toEqual(priorHits);
      expect((await readStatus(sid))?.stats?.invalidations).toBe(invalidations);
      await rememberAs(
        sid,
        "pattern",
        "paint",
        "Mix ochre pigment with water before painting.",
      );
      const after = await deliveredBlock(loaded, sid, both);
      expect(after).toContain(fixedHelm);
      if (together) {
        expect(after).toBe(before);
        expect(await hits()).toEqual(priorHits);
        expect(epochRecomputes(sid)).toHaveLength(moves);
      } else {
        expect(after).toContain(fixedWidget);
        expect(after).not.toContain(widget);
        expect(epochRecomputes(sid)).toHaveLength(moves + 1);
      }
      expect(await deliveredContextBlock(loaded, sid)).toBe(after);
      expect(
        await deliveredBlock(loaded, sid, "quartz renderer diagrams"),
      ).not.toContain(hidden);
    },
  );

  test.each([
    ["system", "before", "no retirement"],
    ["message", "before", "no retirement"],
    ["system", "before", "retirement"],
    ["message", "before", "retirement"],
    ["system", "after", "retirement"],
    ["message", "after", "retirement"],
    ["system", "after", "retirement and open save"],
    ["message", "after", "retirement and open save"],
    ["system", "before", "open replacement"],
    ["message", "before", "open replacement"],
    ["system", "before", "port correction"],
    ["message", "before", "port correction"],
    ["system", "none", "port correction"],
    ["message", "none", "port correction"],
    ["system", "none", "withdraw original"],
    ["message", "none", "withdraw original"],
    ["system", "none", "withdraw intermediate"],
    ["message", "none", "withdraw intermediate"],
    ["system", "before", "withdraw Widget"],
    ["message", "before", "withdraw Widget"],
    ["system", "none", "overlapping terms"],
    ["message", "none", "overlapping terms"],
    ["system", "none", "port only"],
    ["message", "none", "port only"],
    ["system", "before", "port only"],
    ["message", "before", "port only"],
    ["system", "before", "chained port correction"],
    ["message", "before", "chained port correction"],
  ])(
    "%s switches topics after a correction (save timing %s, %s)",
    async (channel, order, scenario) => {
      const sid = "ses-correct-then-pivot";
      const loaded = await loadPlugin(liveRoot);
      rememberSessionDir(sid, liveRoot);
      const widget = seed(
        "pattern",
        "deploy",
        "Widget deployment uses the blue lane.",
        {
          ts: "2026-10-01T09:00:01.000Z",
        },
      );
      let port = seed("pattern", "deploy", "Walrus staging uses port 8443.", {
        ts: "2026-10-01T09:00:02.000Z",
      });
      const chained =
        scenario === "chained port correction" ||
        scenario === "withdraw intermediate";
      const overlap = scenario === "overlapping terms";
      const revokeWidget = scenario === "withdraw Widget";
      const portOnly = scenario === "port only";
      const corrected =
        portOnly ||
        chained ||
        overlap ||
        scenario.startsWith("withdraw ") ||
        scenario === "port correction";
      const helm =
        scenario === "no retirement" || corrected
          ? undefined
          : seed("pattern", "deploy", "Signed charts require helm.", {
              ts: "2026-10-01T09:00:03.000Z",
              status: "open",
            });
      const credits: string[][] = [];
      const sessions = testEpochs(async (_sid, rows) => {
        credits.push(rows.map((row) => row.ts));
      }, 275);
      const request = epochRequests(sessions, sid, channel);
      const first = await request(
        overlap
          ? "Which widget deployment lane is used for staging?"
          : "widget deployment",
      );
      expect(first).toContain("blue lane");
      const replaceThread = scenario === "open replacement";
      if (helm && !replaceThread) {
        await updateDeployment(
          loaded,
          sid,
          helm,
          "Signed packages now require helm.",
          "settled",
        );
        expect(await request()).toBe(first);
      }
      const next = portOnly
        ? widget
        : await correctWidget(loaded, sessions, sid, widget);
      expect(await request()).toBe(first);
      if (helm && replaceThread) {
        await updateDeployment(
          loaded,
          sid,
          helm,
          "Rotate the violet beacon monthly.",
          "open",
        );
      }
      if (chained) {
        port = await updateDeployment(
          loaded,
          sid,
          port,
          "Walrus staging uses port 8444.",
          "settled",
        );
      }
      const previousPort = port;
      if (corrected) {
        port = await updateDeployment(
          loaded,
          sid,
          port,
          overlap
            ? "The Walrus staging port is 9443. Widget deployment lane checks use the widget deployment staging dashboard to show which staging deployment lane is in use."
            : "Walrus staging uses port 9443.",
          "settled",
        );
        expect(await request()).toBe(first);
      }
      const open = scenario === "retirement and open save";
      const save = () =>
        rememberAs(
          sid,
          "context",
          "paint",
          open
            ? "Mix ochre pigment with water before painting."
            : "For the Walrus staging port number stencil, mix ochre pigment with water and use the dry brush only on the sample paint panel.",
          open ? "open" : "settled",
        );
      if (order === "before") {
        await save();
        expect(await request()).toBe(first);
      }
      if (revokeWidget) await addBlock(widget, "withdraw the original lane");
      if (
        scenario === "withdraw original" ||
        scenario === "withdraw intermediate"
      )
        await addBlock(previousPort, "withdraw an old port");
      const pivot = await request("What port number does Walrus staging use?");
      expect(pivot).toContain(
        overlap ? "port is 9443" : corrected ? "port 9443" : "port 8443",
      );
      if (corrected) expect(pivot).not.toContain("8443");
      if (replaceThread) {
        expect(pivot).toContain("violet beacon");
        expect(pivot).not.toContain("Signed charts");
      }
      expect(pivot).not.toContain("ochre pigment");
      if (order === "after") await save();
      expect(await request()).toBe(pivot);
      expect(await request("Walrus staging port number")).toBe(pivot);
      expect(credits).toEqual([[widget], [port]]);
      expect((await sessions.buildPayload(sid))?.stats?.invalidations).toBe(1);
      if (!overlap) {
        expect(await request("widget deployment")).toContain(
          portOnly ? "blue lane" : "green lane",
        );
        expect(credits).toEqual([[widget], [port], [next]]);
      }
      await loaded.cleanup();
    },
  );

  test.each([
    ["system", "combined question"],
    ["message", "combined question"],
    ["system", "combined question after block"],
    ["message", "combined question after block"],
    ["system", "rebuild then block"],
    ["message", "rebuild then block"],
  ])("%s keeps a corrected port after a %s", async (channel, scenario) => {
    const sid = "ses-multiple-corrections";
    const rebuild = scenario === "rebuild then block";
    const loaded = await loadPlugin(liveRoot);
    rememberSessionDir(sid, liveRoot);
    const widget = seed(
      "pattern",
      "deploy",
      "Widget deployment uses the blue lane.",
      { ts: "2026-10-01T09:00:01.000Z" },
    );
    const port = seed("pattern", "deploy", "Walrus staging uses port 8443.", {
      ts: "2026-10-01T09:00:02.000Z",
    });
    const helm = seed("pattern", "deploy", "Signed charts require helm.", {
      ts: "2026-10-01T09:00:03.000Z",
      status: rebuild ? "open" : "settled",
    });
    const credits: string[][] = [];
    const sessions = testEpochs(async (_sid, rows) => {
      credits.push(rows.map((row) => row.ts));
    });
    const request = epochRequests(sessions, sid, channel);
    const changePort = () =>
      updateDeployment(
        loaded,
        sid,
        port,
        "Walrus staging uses port 9443.",
        "settled",
      );
    let currentPort = port;
    const portFirst = scenario === "combined question";
    if (portFirst) {
      const before = await request("signed charts helm");
      expect(before).toContain("Signed charts");
      currentPort = await changePort();
      expect(await request()).toBe(before);
    }
    const lane = await request("widget deployment lane");
    expect(lane).toContain("blue lane");
    const currentWidget = await correctWidget(loaded, sessions, sid, widget);
    expect(await request()).toBe(lane);
    if (!portFirst) {
      currentPort = await changePort();
      expect(await request()).toBe(lane);
    }
    if (rebuild) {
      rememberSessionDir("sibling", liveRoot);
      await updateDeployment(
        loaded,
        "sibling",
        helm,
        "Signed charts need the violet helm beacon.",
        "open",
      );
      expect(await request()).toContain("violet helm beacon");
    }
    if (!portFirst) await addBlock(port, "withdraw the former port");
    const count = credits.length;
    const moves = (await sessions.buildPayload(sid))?.stats?.invalidations ?? 0;
    const answer = await request(
      rebuild
        ? "What port number does Walrus staging use?"
        : "Which widget deployment lane is used and what port number does Walrus staging use?",
    );
    expect(answer).toContain("9443");
    expect(answer).not.toContain("8443");
    expect(answer).not.toContain("blue lane");
    if (!rebuild) expect(answer).toContain("green lane");
    expect(await request()).toBe(answer);
    expect(
      await request(
        rebuild
          ? "Walrus staging port number"
          : "widget deployment lane and Walrus staging port number",
      ),
    ).toBe(answer);
    expect((await sessions.buildPayload(sid))?.stats?.invalidations).toBe(
      moves + 1,
    );
    const expected = rebuild ? [currentPort] : [currentWidget, currentPort];
    expect(credits.slice(count).map((ids) => ids.toSorted())).toEqual([
      expected.toSorted(),
    ]);
    await loaded.cleanup();
  });

  test.each(["predecessor block", "other thread block", "no-cache-freeze"])(
    "a rebuild after %s delivers the current open thread before the topic changes",
    async (trigger) => {
      const sid = "ses-open-replacement";
      const loaded = await loadPlugin(liveRoot);
      rememberSessionDir(sid, liveRoot);
      const widget = seed(
        "pattern",
        "deploy",
        "Widget deployment uses the blue lane.",
        {
          ts: "2026-10-01T09:00:01.000Z",
        },
      );
      const port = seed("pattern", "deploy", "Walrus staging uses port 8443.", {
        ts: "2026-10-01T09:00:02.000Z",
        status: "open",
        ...(trigger === "no-cache-freeze" ? { tags: "no-cache-freeze" } : {}),
      });
      const torch = seed("pattern", "deploy", "Rotate the torch beacon.", {
        ts: "2026-10-01T09:00:03.000Z",
        status: "open",
      });
      await deliveredBlock(loaded, sid, "widget deployment");
      const before = await deliveredSystem(loaded, sid);
      expect(before).toContain("blue lane");
      expect(before).toContain("8443");
      expect(before).toContain("torch");
      await updateDeployment(
        loaded,
        sid,
        widget,
        "Widget deployment uses the green lane.",
        "settled",
      );
      expect(await deliveredSystem(loaded, sid)).toBe(before);
      await updateDeployment(
        loaded,
        sid,
        port,
        "Walrus staging uses port 9443.",
        "open",
      );
      if (trigger !== "no-cache-freeze") {
        expect(await deliveredSystem(loaded, sid)).toBe(before);
        await addBlock(
          trigger === "predecessor block" ? port : torch,
          "withdraw an open thread",
        );
      }
      const rebuilt = await deliveredSystem(loaded, sid);
      expect(rebuilt).toContain("green lane");
      expect(rebuilt).toContain("9443");
      expect(rebuilt).not.toContain("8443");
      if (trigger === "other thread block")
        expect(rebuilt).not.toContain("torch");
      expect(await deliveredSystem(loaded, sid)).toBe(rebuilt);
      const next = await deliveredBlock(
        loaded,
        sid,
        "What port number does Walrus staging use?",
      );
      expect(next).toContain("9443");
      expect(
        await deliveredBlock(loaded, sid, "Walrus staging port number"),
      ).toBe(next);
      await loaded.cleanup();
    },
  );

  test.each(["old", "current"])(
    "blocking the %s version before the next request respects the active correction",
    async (version) => {
      const sid = "ses-update-before-block";
      const loaded = await loadPlugin(liveRoot);
      seed("pattern", "deploy", "Widget deployment uses the blue lane.", {
        ts: "2026-10-01T09:00:01.000Z",
      });
      const old = seed("pattern", "deploy", "Walrus staging uses port 8443.", {
        ts: "2026-10-01T09:00:02.000Z",
      });
      expect(await deliveredBlock(loaded, sid, "widget deployment")).toContain(
        "blue lane",
      );
      const current = await updateDeployment(
        loaded,
        sid,
        old,
        "Walrus staging uses port 9443.",
        "settled",
      );
      await addBlock(version === "old" ? old : current, "withdraw one version");
      const result = await deliveredBlock(
        loaded,
        sid,
        "Walrus staging port number",
      );
      expect(result).not.toContain("8443");
      if (version === "old") expect(result).toContain("9443");
      else expect(result).not.toContain("9443");
      await loaded.cleanup();
    },
  );

  test("a held correction survives a rephrasing and ends when another row enters the block", async () => {
    const old = "The widget deployment uses the blue release lane for staging.";
    const corrected =
      "The widget deployment uses the green release lane for staging.";
    const extra =
      "The helm deploy renders chart templates for the production cluster.";
    const id = seed("pattern", "deploy", old, {
      ts: "2026-10-01T09:00:00.000Z",
    });
    seed("pattern", "helm", extra, { ts: "2026-10-02T09:00:00.000Z" });
    const loaded = await loadPlugin(liveRoot);
    const sid = "ses-held-prompt";
    const before = await deliveredBlock(
      loaded,
      sid,
      "widget deployment release lane staging",
    );
    expect(before).toContain(old);
    expect(before).not.toContain(extra);
    await updateDeployment(loaded, sid, id, corrected);
    expect(await deliveredContextBlock(loaded, sid)).toBe(before);
    expect(
      await deliveredBlock(loaded, sid, "staging widget release lane"),
    ).toBe(before);
    expect(epochRecomputes(sid).map((e) => e.reason)).toEqual(["first"]);

    const after = await deliveredBlock(
      loaded,
      sid,
      "widget deployment release lane and helm chart templates",
    );
    expect(after).toContain(corrected);
    expect(after).toContain(extra);
    expect(after).not.toContain(old);
    expect(epochRecomputes(sid).map((e) => e.reason)).toEqual([
      "first",
      "prompt_reveal",
    ]);
    expect((await readStatus(sid))?.stats?.storeMoves).toBe(0);
  });

  test("a same-session update preserves the riding bytes and fresh sessions see the correction", async () => {
    const old = "The widget deployment uses the blue release lane for staging.";
    const correction =
      "The widget deployment uses the green release lane for staging.";
    const latest =
      "The widget deployment uses the silver release lane for staging.";
    const prompt =
      "Which release lane does the widget deployment use for staging?";
    const originalTs = seed("pattern", "deploy", old);
    const loaded = await loadPlugin(liveRoot);
    const sid = "ses-update";
    expect(await deliveredBlock(loaded, sid, prompt)).toContain(old);
    const frozen = await deliveredSystem(loaded, sid);
    const initialInvalidations = (await readStatus(sid))?.stats?.invalidations;
    expect(initialInvalidations).toBe(0);

    let target = originalTs;
    for (const content of [correction, latest]) {
      target = await updateDeployment(loaded, sid, target, content);
      expect(await deliveredSystem(loaded, sid)).toBe(frozen);
    }

    expect(epochRecomputes(sid).map((e) => e.reason)).toEqual(["first"]);
    expect((await readStatus(sid))?.stats?.invalidations).toBe(
      initialInvalidations,
    );
    const fresh = await deliveredBlock(loaded, "ses-update-fresh", prompt);
    expect(fresh).toContain(latest);
    expect(fresh).not.toContain(old);
    expect(fresh).not.toContain(correction);

    // The predecessor is already superseded, so blocking it does not change
    // the active store fingerprint. Its frozen text still must be withdrawn.
    await addBlock(originalTs, "withdraw old content");
    const afterBlock = await deliveredSystem(loaded, sid);
    expect(afterBlock).toContain(latest);
    expect(afterBlock).not.toContain(old);
    expect(epochRecomputes(sid).map((e) => e.reason)).toEqual([
      "first",
      "store_changed",
    ]);
    const status = (await readStatus(sid))!;
    expect(status.stats?.invalidations).toBe(1);
    expect(status.stats?.storeMoves).toBe(0);
    expect(cacheLines(status)).toContain(
      "  byte moves with a changed store fingerprint    0 this session",
    );
  });

  test("compaction ends a held correction and delivers the current memory", async () => {
    const original =
      "The widget deployment uses the blue release lane for staging.";
    const corrected =
      "The widget deployment uses the green release lane for staging.";
    const prompt = "Which widget deployment release lane is used for staging?";
    const sid = "ses-held-compaction";
    const id = seed("pattern", "deploy", original);
    const loaded = await loadPlugin(liveRoot);
    expect(await deliveredBlock(loaded, sid, prompt)).toContain(original);
    const frozen = await deliveredSystem(loaded, sid);
    await updateDeployment(loaded, sid, id, corrected);
    expect(await deliveredSystem(loaded, sid)).toBe(frozen);

    await loaded.sessionHooks["compaction"]!({ sessionID: sid });
    expect(await deliveredSystem(loaded, sid)).not.toContain(original);
    await deliveredBlock(loaded, sid, prompt);
    const after = await deliveredSystem(loaded, sid);
    expect(after).toContain(corrected);
    expect(after).not.toContain(original);
    expect(epochRecomputes(sid).map((e) => e.reason)).toEqual([
      "first",
      "first",
    ]);

    const fresh = "ses-held-compaction-fresh";
    await deliveredBlock(loaded, fresh, prompt);
    expect(after).toBe(await deliveredSystem(loaded, fresh));
  });

  test.each([
    "foreign",
    "opt-out",
    "redacted successor",
    "frontier",
    "reopened frontier",
    "budget",
  ] as const)(
    "%s correction still refreshes the next request",
    async (mode) => {
      const old =
        "The widget deployment uses the blue release lane for staging.";
      const correction =
        "The widget deployment uses the green release lane for staging." +
        (mode === "budget"
          ? " It also prints the preview on each build.".repeat(8)
          : "");
      const redacted =
        "The widget deployment release lane for staging has been redacted.";
      const prompt =
        "Which release lane does the widget deployment use for staging?";
      const sid = "ses-update-control";
      if (mode === "budget") process.env.OPENCODE_MEMORY_INJECT_BUDGET = "180";
      const originalTs = seed("pattern", "deploy", old, {
        ...(mode === "opt-out" ? { tags: "no-cache-freeze" } : {}),
        ...(mode === "frontier" ? { status: "open" } : {}),
      });
      const loaded = await loadPlugin(liveRoot);
      const before = await deliveredBlock(loaded, sid, prompt);
      expect(before).toContain(old);
      const successor = await updateDeployment(
        loaded,
        mode === "foreign" ? "ses-other-writer" : sid,
        originalTs,
        correction,
        mode === "reopened frontier" ? "open" : undefined,
      );
      if (mode === "redacted successor") rewriteContent(successor, redacted);
      const after = await deliveredSystem(loaded, sid);
      if (mode === "budget") expect(after).not.toContain(correction);
      else
        expect(after).toContain(
          mode === "redacted successor" ? redacted : correction,
        );
      expect(after).not.toContain(old);
      expect(epochRecomputes(sid).map((e) => e.reason)).toEqual([
        "first",
        "store_changed",
      ]);
    },
  );

  test.each([
    ["system", "topic switch", "block widget"],
    ["message", "topic switch", "block widget"],
    ["system", "rephrase", "block widget"],
    ["message", "rephrase", "block widget"],
    ["system", "frontier update", "block widget"],
    ["message", "frontier update", "block widget"],
    ["system", "frontier update", "block frontier"],
    ["message", "frontier update", "redact frontier"],
    ["system", "verified update", "block widget"],
    ["message", "verified update", "block widget"],
    ["system", "verified update", "competing save"],
    ["message", "verified update", "competing save"],
    ["system", "verified update", "block frontier"],
    ["message", "verified update", "block frontier"],
    ["system", "verified update", "redact frontier"],
    ["message", "verified update", "redact frontier"],
    ["system", "frontier update", "block omitted thread"],
    ["message", "frontier update", "block omitted thread"],
    ["system", "verified update", "block omitted thread"],
    ["message", "verified update", "block omitted thread"],
  ])(
    "%s delivery after a %s with a retired match, then %s",
    async (channel, mode, action) => {
      const sid = "ses-retired-at-pivot";
      const loaded = await loadPlugin(liveRoot);
      rememberSessionDir(sid, liveRoot);
      seed("pattern", "build", "Build with make all.", {
        ts: "2026-10-01T09:00:00.000Z",
      });
      const open = mode === "frontier update" || mode === "verified update";
      const retired = seed("pattern", "deploy", "Signed charts require helm.", {
        ts: "2026-10-01T09:00:01.000Z",
        status: open ? "open" : "settled",
      });
      const widget = seed(
        "pattern",
        "deploy",
        "Widget deployment uses the blue lane.",
        {
          ts: "2026-10-01T09:00:02.000Z",
        },
      );
      let credits = 0;
      const omitted = action === "block omitted thread";
      if (omitted) {
        for (const second of [0, 3, 4]) {
          seed(
            "pattern",
            "orchard",
            `Inspect orchard row ${second} for signs of winter frost.`,
            {
              ts: `2026-10-01T09:00:0${second}.500Z`,
              status: "open",
            },
          );
        }
      }
      const competing =
        action === "competing save" || (omitted && mode === "verified update");
      const sessions = testEpochs(
        async () => {
          credits++;
        },
        competing ? 275 : 1200,
        omitted ? 230 : 3600,
      );
      const request = epochRequests(sessions, sid, channel);
      const repeat = mode === "rephrase";
      expect(
        await request(repeat ? "widget deployment" : "build make"),
      ).toContain(repeat ? "blue lane" : "Build with make");
      await updateDeployment(
        loaded,
        sid,
        retired,
        "Signed packages now require helm.",
        "settled",
      );
      const before = await request("signed charts widget deployment");
      expect(before).toContain("blue lane");
      expect(sessions.relevance(sid)).not.toContain("Signed charts");
      expect(before.includes("Signed charts")).toBe(open && !omitted);
      if (omitted) {
        expect(before).toContain("Inspect orchard row 4");
        expect(before).toContain("+ 2 open threads omitted");
      }
      expect(credits).toBe(repeat ? 1 : 2);
      const invalidations = async () =>
        (await sessions.buildPayload(sid))?.stats?.invalidations;
      expect(await invalidations()).toBe(repeat ? 0 : 1);
      if (mode === "verified update") {
        await correctWidget(loaded, sessions, sid, widget);
        expect(await request()).toBe(before);
        expect(credits).toBe(2);
        expect(await invalidations()).toBe(1);
      }
      if (action === "block frontier" || action === "redact frontier") {
        if (action === "block frontier")
          await addBlock(retired, "withdraw Helm");
        else rewriteContent(retired, "Withdrawn.");
        const fresh = await request();
        expect(fresh).not.toContain("Signed charts require helm.");
        expect(fresh).toContain(
          mode === "verified update" ? "green lane" : "blue lane",
        );
        expect(await invalidations()).toBe(2);
        const afterWithdrawal = credits;
        expect(await request()).toBe(fresh);
        expect(credits).toBe(afterWithdrawal);
        expect(await invalidations()).toBe(2);
        await loaded.cleanup();
        return;
      }
      await rememberAs(
        sid,
        "context",
        "paint",
        competing
          ? "The signed charts for widget deployment specify ochre pigment and a dry brush on the sample paint panel."
          : "Mix ochre pigment with water before painting.",
        competing ? "settled" : "open",
      );
      const after = await request();
      expect(after).toBe(before);
      expect(credits).toBe(repeat ? 1 : 2);
      expect(await invalidations()).toBe(repeat ? 0 : 1);
      if (omitted) {
        await addBlock(retired, "withdraw omitted Helm");
        expect(await request()).toBe(before);
        expect(credits).toBe(2);
        expect(await invalidations()).toBe(1);
      }
      await addBlock(widget, "withdraw deployment instructions");
      expect(await request()).not.toContain("blue lane");
      await loaded.cleanup();
    },
  );

  test("non-riding predecessor correction is absorbed; a fresh session sees it", async () => {
    // The cache-bust fix: a session's own retirement of a row that was NOT
    // riding (never in the relevance block) is absorbed. The frozen bytes keep
    // riding, because the correction is information the session already has in
    // its transcript — superseding a non-riding open/settled row no longer
    // moves the epoch. This is the D-session case (an open frontier question
    // retired mid-run) that used to bust the full prompt cache.
    const old = "The local warehouse catalog labels are printed on cardstock.";
    const correction =
      "The widget deployment uses the green release lane for staging.";
    const prompt =
      "Which release lane does the widget deployment use for staging?";
    const sid = "ses-update-nonriding";
    const originalTs = seed("pattern", "deploy", old);
    const loaded = await loadPlugin(liveRoot);
    const before = await deliveredBlock(loaded, sid, prompt);
    expect(before).not.toContain(old); // non-riding: never entered the block
    const frozen = await deliveredSystem(loaded, sid);
    await updateDeployment(loaded, sid, originalTs, correction);
    // The session's own supersession does not bust: delivered bytes are frozen.
    expect(await deliveredSystem(loaded, sid)).toBe(frozen);
    expect(epochRecomputes(sid).map((e) => e.reason)).toEqual(["first"]);
    // A fresh session builds from the current store: it sees the correction
    // and not the retired row — the correction compounds at the next session.
    const fresh = await deliveredBlock(
      loaded,
      "ses-update-nonriding-fresh",
      prompt,
    );
    expect(fresh).toContain(correction);
    expect(fresh).not.toContain(old);
  });

  test("a chained own-update is absorbed; a fresh session sees the final refinement", async () => {
    // Absorption checked the DIRECT successor only, so a session that
    // refined a row it had just refined (A -> B -> C) moved the epoch on
    // the second update: B is superseded, absent from `extra`, and A's
    // chain no longer ended at an own row. The walk resolves the chain —
    // every link is a post-freeze row the session itself wrote, ending at
    // C, which the session kept. Own-updates fire no recompute, one step
    // or two.
    const old = "The local warehouse catalog labels are printed on cardstock.";
    const refined =
      "The widget deployment uses the green release lane for staging.";
    const final =
      "The widget deployment uses the green release lane for staging builds.";
    const prompt =
      "Which release lane does the widget deployment use for staging?";
    const sid = "ses-update-chain";
    const originalTs = seed("pattern", "deploy", old);
    const loaded = await loadPlugin(liveRoot);
    const before = await deliveredBlock(loaded, sid, prompt);
    expect(before).not.toContain(old); // non-riding: never entered the block
    const frozen = await deliveredSystem(loaded, sid);
    const b = await updateDeployment(loaded, sid, originalTs, refined);
    expect(await deliveredSystem(loaded, sid)).toBe(frozen);
    await updateDeployment(loaded, sid, b, final);
    // The second own-update absorbs too: the chain from the frozen row ends
    // at the session's own kept row, not at the superseded middle one.
    expect(await deliveredSystem(loaded, sid)).toBe(frozen);
    expect(epochRecomputes(sid).map((e) => e.reason)).toEqual(["first"]);
    // A fresh session builds from the current store: the final refinement,
    // with both retired rows gone — the correction compounds at the next
    // session.
    const fresh = await deliveredBlock(
      loaded,
      "ses-update-chain-fresh",
      prompt,
    );
    expect(fresh).toContain(final);
    expect(fresh).not.toContain(old);
    expect(fresh).not.toContain(refined);
  });

  test("retiring a riding row still busts so the store stops vouching for it", async () => {
    const riding = seed(
      "pattern",
      "build",
      "Run the build with make all from the repo root.",
    );
    const loaded = await loadPlugin(liveRoot);
    const sid = "ses-correct";
    // The row rides the frozen block from the first request.
    const before = await deliveredBlock(
      loaded,
      sid,
      "how do I run the build from the repo root",
    );
    expect(before).toContain("make all");

    // The session retires the row it is riding. The model already holds the old
    // fact, so freezing here would leave the store silently vouching for
    // something superseded — a correction is not "already in the transcript".
    // A retirement edits a pre-freeze row in place, so it is not a foreign
    // addition and still moves the prefix.
    await markSuperseded(riding, {
      superseded_by: "2026-01-01T00:00:00.000Z",
      reason: "test correction",
    });
    const fixed = await deliveredSystem(loaded, sid);
    expect(fixed).not.toContain("make all");
    expect(epochRecomputes(sid).map((e) => e.reason)).toEqual([
      "first",
      "store_changed",
    ]);
  });

  test.each([
    "viewer edit",
    "import",
    "undo",
    "hand-redacted predecessor",
    "blocked successor",
    "decay",
    "consolidation",
    "convergence",
  ] as const)(
    "%s can replace a held correction on the next request",
    async (mode) => {
      const original =
        "The widget deployment uses the blue release lane for staging.";
      const corrected =
        "The widget deployment uses the green release lane for staging.";
      const external =
        "Check the widget deployment release lane on the operator dashboard.";
      const prompt =
        "Which widget deployment release lane is used for staging?";
      const sid = "ses-held-correction";
      const id = seed(
        "pattern",
        "deploy",
        mode === "undo" ? external : original,
      );
      if (mode === "convergence") {
        seed(
          "pattern",
          "router",
          "The router cutover remains an open thread.",
          {
            status: "open",
            ts: "2026-10-01T09:00:00.000Z",
          },
        );
      }
      let snapshot: string | undefined;
      if (mode === "undo") {
        [snapshot] = await snapshotFiles([
          join(memoryRoot(), `${id.slice(0, 10)}.logfmt`),
        ]);
        rewriteContent(id, original);
      }
      const loaded = await loadPlugin(liveRoot);
      expect(await deliveredBlock(loaded, sid, prompt)).toContain(original);
      const before = await deliveredSystem(loaded, sid);
      const successor = await updateDeployment(loaded, sid, id, corrected);
      expect(await deliveredSystem(loaded, sid)).toBe(before);

      switch (mode) {
        case "viewer edit":
          await editMemory({
            ts: successor,
            type: "pattern",
            scope: "deploy",
            content: external,
            reason: "replace the deployment guidance",
          });
          break;
        case "import": {
          const file = join(memoryRoot(), "deployment.jsonl");
          writeFileSync(
            file,
            JSON.stringify({
              type: "pattern",
              scope: "deploy",
              content: external,
            }) + "\n",
          );
          const result = await loaded.tools.memory_import.execute(
            { file },
            { sessionID: sid, id: "import-deployment" },
          );
          expect(result.content).toContain("1 promoted");
          break;
        }
        case "undo": {
          if (!snapshot) throw new Error("Missing rollback snapshot");
          const result = await loaded.tools.memory_undo.execute(
            { snapshot, force: true },
            { sessionID: sid, id: "undo-deployment" },
          );
          expect(result.content).toStartWith("Restored ");
          break;
        }
        case "hand-redacted predecessor":
          rewriteContent(id, "The previous staging instruction was redacted.");
          break;
        case "blocked successor":
          await addBlock(successor, "withdraw corrected content");
          break;
        case "decay":
          expect(
            await markSuperseded(successor, {
              superseded_by: "decay",
              reason: "decay",
            }),
          ).toBe(true);
          break;
        case "consolidation": {
          const survivor = seed("pattern", "deploy", external, {
            ts: "2026-10-04T09:00:00.000Z",
          });
          expect(
            await markSuperseded(successor, {
              superseded_by: survivor,
              reason: "consolidate duplicate deployment guidance",
              symbol: successor,
              from: successor,
              to: survivor,
            }),
          ).toBe(true);
          break;
        }
        case "convergence":
          mkdirSync(evidenceDir(), { recursive: true });
          appendFileSync(
            join(evidenceDir(), "2026-10-03.logfmt"),
            formatLine({
              ev: "session_convergence",
              session: "another-session",
              turns_to_tap: 2,
            }) + "\n",
          );
          await deliveredBlock(loaded, sid, "staging widget release lane");
          break;
      }

      const after = await deliveredSystem(loaded, sid);
      if (mode === "blocked successor" || mode === "decay") {
        expect(after).not.toContain(corrected);
      } else if (
        mode === "hand-redacted predecessor" ||
        mode === "convergence"
      ) {
        expect(after).toContain(corrected);
      } else {
        expect(after).toContain(external);
      }
      if (mode === "consolidation") expect(after).not.toContain(corrected);
      if (mode === "convergence")
        expect(after).toContain("Convergence tracking:");
      expect(after).not.toContain(original);
      expect(epochRecomputes(sid).map((e) => e.reason)).toEqual([
        "first",
        mode === "convergence" ? "prompt_reveal" : "store_changed",
      ]);
    },
  );

  test("a hand-redaction of a row this session authored still busts", async () => {
    seed("pattern", "build", "Run the build with make all from the repo root.");
    const loaded = await loadPlugin(liveRoot);
    const sid = "ses-redact-own";
    const own = await rememberAs(
      sid,
      "learning",
      "deploy",
      "Deploy the build with make ship from the shipyard runner, not CI.",
    );
    await deliveredBlock(
      loaded,
      sid,
      "how do I deploy the build from the repo root",
    );
    // A foreign write adopts the epoch, so this row is now riding the prefix.
    await rememberAs(
      "ses-other",
      "pattern",
      "deploy",
      "Deploy the build from the deploy runner, not a laptop.",
    );
    expect(await deliveredSystem(loaded, sid)).toContain("shipyard");

    // A human rewrites the row behind the session's back. The session did not
    // author that edit, so the freeze must not hold it.
    rewriteContent(own, "Deploy the build with make ship from CI.");
    const fixed = await deliveredSystem(loaded, sid);
    expect(fixed).not.toContain("shipyard");
  });
});

describe("capToBudget", () => {
  test("keeps whole lines while the joined length fits and drops the rest", () => {
    const block = ["header", "aaaa", "bbbb", "cccc"].join("\n"); // 21 chars total
    expect(capToBudget(block, 11)).toBe("header\naaaa");
    expect(capToBudget(block, 12)).toBe("header\naaaa"); // adding bbbb would make 16
    expect(capToBudget(block, 16)).toBe("header\naaaa\nbbbb");
    expect(capToBudget(block, 21)).toBe(block);
  });

  test("an exact fit keeps a plain first line but drops a lone heading", () => {
    expect(capToBudget("header\naaaa", 6)).toBe("header");
    expect(capToBudget("## abc\naaaa", 6)).toBe("");
  });

  test("returns empty string when even the header line exceeds the budget", () => {
    expect(capToBudget("## Relevant durable memory\n- x", 10)).toBe("");
  });

  test("returns empty string when only header lines survive (no dangling header)", () => {
    const long = "- pattern/s: " + "x".repeat(2000);
    expect(capToBudget("## Relevant durable memory\n" + long, 1200)).toBe("");
    expect(capToBudget("## A\n## B\n" + long, 1200)).toBe("");
  });

  test("skips an over-long line and keeps later lines that fit", () => {
    const block = ["## H", "- " + "x".repeat(500), "- short fact"].join("\n");
    expect(capToBudget(block, 60)).toBe("## H\n- short fact");
  });
});

describe("injectBudget", () => {
  test("defaults to 1200; honors a valid env override; ignores invalid ones", () => {
    expect(injectBudget()).toBe(1200);
    process.env.OPENCODE_MEMORY_INJECT_BUDGET = "750";
    expect(injectBudget()).toBe(750);
    process.env.OPENCODE_MEMORY_INJECT_BUDGET = "not-a-number";
    expect(injectBudget()).toBe(1200);
    process.env.OPENCODE_MEMORY_INJECT_BUDGET = "-5";
    expect(injectBudget()).toBe(1200);
  });
});

describe("frontierBudget", () => {
  test("defaults to 3x injectBudget; honors its own env override; ignores invalid ones", () => {
    expect(frontierBudget()).toBe(3600);
    process.env.OPENCODE_MEMORY_INJECT_BUDGET = "750";
    expect(frontierBudget()).toBe(2250);
    expect(frontierBudget(900)).toBe(2700);
    process.env.OPENCODE_MEMORY_FRONTIER_BUDGET = "5000";
    expect(frontierBudget(900)).toBe(5000);
    process.env.OPENCODE_MEMORY_FRONTIER_BUDGET = "not-a-number";
    expect(frontierBudget(900)).toBe(2700);
    process.env.OPENCODE_MEMORY_FRONTIER_BUDGET = "-5";
    expect(frontierBudget(900)).toBe(2700);
  });
});

describe("storeVersion", () => {
  for (const [field, query] of [
    ["kw", "zephyrlane marigold"],
    ["files", "src/zephyrlane.ts"],
  ] as const) {
    test(`repeated prompts follow ${field} changes without crediting identical bytes twice`, async () => {
      const sid = "ses-alias";
      rememberSessionDir(sid, liveRoot);
      const content =
        "The staging API rate limit is 120 requests per minute per key.";
      const ts = seed("pattern", "api", content, { status: "settled" });
      const file = join(memoryRoot(), `${ts.split("T")[0]}.logfmt`);
      const row = parseLine(readFileSync(file, "utf8").trim());
      // Model the alias write when retirement fails. A normal retirement
      // already changes the active row set and forces a refresh.
      const replaceKeys = (keys?: string) =>
        writeFileSync(file, `${formatLine({ ...row, [field]: keys })}\n`);
      const credits: string[][] = [];
      const sessions = testEpochs(async (_sid, rows) => {
        credits.push(rows.map((m) => m.ts));
      });
      const deliver = async () => {
        await sessions.prompt(sid, query);
        const parts: string[] = [];
        await sessions.deliver(sid, (text) => parts.push(text));
        return parts
          .filter((text) => text.includes("## Relevant durable memory"))
          .join("");
      };
      replaceKeys("unrelated.txt");
      expect(await deliver()).not.toContain(content);
      const initialCalls = credits.length;
      const initialEvents = epochRecomputes(sid).length;
      replaceKeys(query);
      const added = await deliver();
      expect(added).toContain(content);
      expect(credits.slice(initialCalls)).toEqual([[ts]]);
      expect(epochRecomputes(sid)).toHaveLength(initialEvents + 1);
      replaceKeys(`${query},unrelated.txt`);
      expect(await deliver()).toBe(added);
      expect(credits.slice(initialCalls)).toEqual([[ts]]);
      expect(epochRecomputes(sid)).toHaveLength(initialEvents + 1);
      replaceKeys();
      expect(await deliver()).not.toContain(content);
    });
  }

  test("stable for unchanged rows; changes when visible content changes", async () => {
    expect(await storeVersion()).toBe("0:"); // empty store
    const ts = seed("pattern", "s", "one durable fact");
    const v = await storeVersion();
    expect(v.startsWith("1:")).toBe(true);
    expect(await storeVersion()).toBe(v);
    rewriteContent(ts, "one durable fact, redacted");
    expect(await storeVersion()).not.toBe(v);
  });
});
