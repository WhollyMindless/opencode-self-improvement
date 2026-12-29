import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { registerHooks, type RideAt } from "../../src/runtime/events.ts";
import type {
  ContextEvent,
  LifecycleHandlers,
} from "../../src/host/lifecycle.ts";
import { ev, readEvidenceLog } from "../helpers/logfmt.ts";
import { guarded } from "../../src/core/hooks.ts";
import { createSessionContext } from "../../src/identity/session-context.ts";
import { rememberSessionDir } from "../../src/identity/repokey.ts";
import { createInjectionEpochs } from "../../src/inject/epochs.ts";
import { PULL_SHIPPED } from "../../src/inject/pull.ts";
import { appendMemory } from "../../src/store/files/append.ts";
import type { Memory } from "../../src/store/model/memory.ts";
import type { HitSource } from "../../src/telemetry/ledger.ts";
import { withTempStore } from "../harness.ts";

const store = withTempStore({ prefix: "osi-normalized-lifecycle-" });
const FACT = "ERR_MODULE_NOT_FOUND vite.config.ts requires a clean checkout.";

async function setup() {
  const dir = join(store.root, "project");
  mkdirSync(dir);
  const identity = createSessionContext(
    { fromSession: async () => dir },
    { instanceDir: dir, liveRoot: dir },
  );
  const hits: Array<{
    source: HitSource;
    sid: string;
    rows: Memory[];
    at?: RideAt;
  }> = [];
  const noteHits = async (
    source: HitSource,
    sid: string,
    rows: Memory[],
    _query: string,
    at?: RideAt,
  ) => {
    hits.push({ source, sid, rows, at });
  };
  const measuredTurns = new Map();
  const sessions = createInjectionEpochs({
    budget: 1200,
    frontierBudget: 3600,
    measuredTurns,
    noteHits: async () => {},
  });
  let h!: LifecycleHandlers;
  await registerHooks(
    {
      async register(handlers) {
        h = handlers;
        return { async dispose() {} };
      },
    },
    {
      ...identity,
      guarded,
      sessions,
      instanceDir: dir,
      budget: 1200,
      noteHits,
      measuredTurns,
      flushStatus: sessions.flushStatus,
      pullScope: PULL_SHIPPED,
      getCompactCapture: () => undefined,
      getTurnCapture: () => undefined,
    },
  );
  await appendMemory({
    type: "learning",
    scope: "fixture",
    content: FACT,
    repo: "global",
  });
  return { h, hits, sessions };
}

test("a same-prompt refresh before message handoff pairs outgoing bytes with their receipt", async () => {
  const { h, sessions } = await setup();
  const sid = "same-prompt";
  await h.prompt({ sessionID: sid, text: FACT, promptID: "u" });
  const deliver = sessions.deliver;
  // Interleave another refresh after the first delivery has been built
  // but before its caller can assign the outgoing message.
  sessions.deliver = async (...args) => {
    const delivery = await deliver(...args);
    sessions.addSessionFact(sid, "late fact");
    await deliver(...args);
    return delivery;
  };
  const event: ContextEvent = {
    sessionID: sid,
    promptID: "u",
    promptText: FACT,
    metadataTransport: true,
    observedResults: [],
  };
  await h.context(event);
  expect(event.relevance).toContain("late fact");
  await event.confirmRelevance!(event.relevance!);
  const receipts = ev(readEvidenceLog(), "relevance_delivered");
  expect(receipts).toHaveLength(1);
  expect(receipts[0]).toMatchObject({
    sessionFacts: "1",
    utf8Bytes: String(Buffer.byteLength(event.relevance!)),
  });
});

test.each(["workspace", "turn"])(
  "a displaced message cannot confirm another %s's block",
  async (change) => {
    const { h, sessions } = await setup();
    const sid = "displaced";
    await h.prompt({ sessionID: sid, text: FACT });
    const deliver = sessions.deliver;
    sessions.deliver = async (...args) => {
      const first = await deliver(...args);
      if (change === "workspace") {
        const moved = join(store.root, "moved");
        mkdirSync(moved);
        rememberSessionDir(sid, moved);
      } else await sessions.prompt(sid, "other turn");
      sessions.addSessionFact(sid, "unrelated fact");
      await deliver(...args);
      return first;
    };
    const event: ContextEvent = {
      sessionID: sid,
      metadataTransport: true,
      observedResults: [],
      ...(change === "workspace" ? { promptText: FACT } : {}),
    };
    await h.context(event);
    expect(sessions.relevance(sid)).toContain("unrelated fact");
    expect(event.relevance).toBeUndefined();
    expect(event.confirmRelevance).toBeUndefined();
    expect(ev(readEvidenceLog(), "relevance_delivered")).toHaveLength(0);
  },
);

test("normalized lifecycle settles each session's receipts once before delivering context", async () => {
  const { h, hits } = await setup();
  const results = new Map<string, string>();
  for (const sid of ["normalized-a", "normalized-b"]) {
    await h.prompt({ sessionID: sid, text: "go" });
    await h.afterTool({
      sessionID: sid,
      callID: "same-call",
      tool: "read",
      args: {},
      text: FACT,
      metadata: {},
      appendResult(text) {
        results.set(sid, text);
        return true;
      },
    });
  }
  expect(hits).toEqual([]);
  const observed = (sid: string) => [
    { callID: "same-call", tool: "read", text: results.get(sid)! },
  ];
  await h.context({
    sessionID: "normalized-b",
    observedResults: observed("normalized-a"),
    appendSystem() {},
  });
  expect(hits).toEqual([]);
  const delivered: string[] = [];
  const request = {
    sessionID: "normalized-a",
    observedResults: observed("normalized-a"),
    appendSystem(text: string) {
      expect(hits.filter((hit) => hit.sid === "normalized-a")).toHaveLength(1);
      delivered.push(text);
    },
  };
  await Promise.all([h.context(request), h.context(request)]);
  expect(hits).toHaveLength(1);
  expect(hits[0]).toMatchObject({
    source: "pull",
    sid: "normalized-a",
    at: { turn: 1 },
  });
  expect(hits[0].rows.map((row) => row.content)).toEqual([FACT]);
  expect(delivered.length).toBeGreaterThan(0);
  await h.context({
    sessionID: "normalized-b",
    observedResults: observed("normalized-b"),
  });
  expect(hits.map((hit) => hit.sid)).toEqual(["normalized-a", "normalized-b"]);
});

test("an absent context sink cannot count as a delivered request", async () => {
  const { h, sessions } = await setup();
  const sid = "normalized-no-sink";
  await h.prompt({
    sessionID: sid,
    text: "ERR_MODULE_NOT_FOUND vite.config.ts",
  });
  await h.context({ sessionID: sid, observedResults: [] });
  const before = await sessions.buildPayload(sid);
  expect(before?.stats?.requests).toBe(0);
  const text: string[] = [];
  await h.context({
    sessionID: sid,
    observedResults: [],
    appendSystem: (part) => {
      text.push(part);
    },
  });
  const after = await sessions.buildPayload(sid);
  expect(text.join("\n")).toContain(FACT);
  expect(after?.stats?.requests).toBe(1);
});
