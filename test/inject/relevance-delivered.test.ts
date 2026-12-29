import { expect, test } from "bun:test";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { evidenceDir } from "../../src/core/config/paths.ts";
import { setCurrent } from "../../src/core/state.ts";
import { rememberSessionDir } from "../../src/identity/repokey.ts";
import { createInjectionEpochs } from "../../src/inject/epochs.ts";
import { appendMemory } from "../../src/store/files/append.ts";
import {
  evidenceVisibleTo,
  readerForSession,
} from "../../src/store/model/visibility.ts";
import { droppedEvidenceWrites } from "../../src/telemetry/record.ts";
import { loadPlugin, withTempStore } from "../harness.ts";
import { ev, readEvidenceLog } from "../helpers/logfmt.ts";

const store = withTempStore();
const sid = "ses-delivery";
const prompt = "quartz pricing fallback prompt-canary";
const ordinary = "Quartz pricing fallback is 12 € 🧭 ordinary-canary";
const guided = "Use the violet calendar guided-canary";
const fact = "Réunion at noon fact-canary";
const deliveries = () => ev(readEvidenceLog(), "relevance_delivered");

function epochs(budget = 480) {
  return createInjectionEpochs({
    budget,
    frontierBudget: 1200,
    measuredTurns: new Map(),
    noteHits: async () => {},
  });
}

function seed(content: string, userGuided = false) {
  return appendMemory({
    type: "decision",
    scope: "scope-canary",
    content,
    tags: userGuided ? ["user-guided"] : [],
    repo: "global",
  });
}

test("each handoff reports only frozen post-budget IDs, counts and caller attribution", async () => {
  rememberSessionDir(sid, store.root);
  const elsewhere = join(store.root, "other");
  mkdirSync(elsewhere);
  rememberSessionDir("other", elsewhere);
  setCurrent({ sessionID: "other", callID: "call-canary" });
  const a = await seed(ordinary);
  const b = await seed(guided, true);
  const trimmed = await seed("discard-canary".repeat(50), true);
  const sessions = epochs();
  sessions.addSessionFact(sid, fact);
  await sessions.prompt(sid, prompt);
  expect(deliveries()).toHaveLength(0);
  expect(String(ev(readEvidenceLog(), "epoch_recompute")[0].guided)).toContain(
    trimmed,
  );
  const first: string[] = [];
  await sessions.deliver(sid, (text) => first.push(text));
  const block = first.at(-1) ?? "";
  expect(block).toContain(ordinary);
  expect(block).toContain(guided);
  expect(block).toContain(fact);
  expect(block).not.toContain("discard-canary");
  const bytes = new TextEncoder().encode(block).length;
  expect(bytes).toBeGreaterThan(block.length);

  // The next delivery must still describe the held selection.
  const foreign = await seed("New foreign guidance foreign-canary", true);
  const repeat: string[] = [];
  await sessions.deliver(sid, (text) => repeat.push(text));
  expect(repeat).toEqual(first);
  const lines = deliveries();
  expect(lines).toHaveLength(2);
  for (const line of lines) {
    expect(line).toEqual({
      ev: "relevance_delivered",
      ts: expect.any(String),
      harness: expect.any(String),
      session: sid,
      repo: expect.any(String),
      repoPath: expect.any(String),
      channel: "system",
      mode: "block",
      ids: [b, a].join(","),
      utf8Bytes: String(bytes),
      sessionFacts: "1",
    });
    expect(JSON.stringify(line)).not.toContain("canary");
    expect(evidenceVisibleTo(line, readerForSession(sid), sid)).toBe(true);
    expect(evidenceVisibleTo(line, readerForSession("other"), "other")).toBe(
      false,
    );
  }
  await sessions.prompt("other", prompt);
  await sessions.deliver("other", () => {});
  expect(deliveries().at(-1)?.ids).toContain(foreign);
});

test("unresolved sessions keep empty, facts-only and digest-only deliveries private", async () => {
  const sessions = epochs(1);
  await seed(ordinary);
  await sessions.prompt(sid, prompt);
  await sessions.deliver(sid, () => {});
  sessions.addSessionFact(sid, fact);
  sessions.addSessionFact(sid, fact);
  const parts: string[] = [];
  await sessions.deliver(sid, (text) => {
    parts.push(text);
    sessions.addSessionFact(sid, "late-canary");
  });
  const block = parts.at(-1) ?? "";
  expect(block).toContain(fact);
  expect(block).not.toContain("late-canary");
  await sessions.deliver(sid, () => {}, true, true);
  const lines = deliveries();
  expect(
    lines.map(({ mode, ids, utf8Bytes, sessionFacts }) => [
      mode,
      ids,
      utf8Bytes,
      sessionFacts,
    ]),
  ).toEqual([
    ["empty", "", "0", "0"],
    ["block", "", String(new TextEncoder().encode(block).length), "1"],
    ["digest_only", "", "0", "0"],
  ]);
  for (const line of lines) {
    expect(line.sid).toBe(sid);
    expect(evidenceVisibleTo(line, readerForSession("other"), "other")).toBe(
      false,
    );
  }
});

test("a failed push has no receipt and a failed evidence write leaves delivery intact", async () => {
  const sessions = epochs();
  await seed(ordinary);
  await sessions.prompt(sid, prompt);
  await expect(
    sessions.deliver(sid, (text) => {
      if (text.includes(ordinary)) throw new Error("rejected");
    }),
  ).rejects.toThrow("rejected");
  expect(deliveries()).toHaveLength(0);
  renameSync(evidenceDir(), join(store.root, "prior-evidence"));
  writeFileSync(evidenceDir(), "unwritable directory");
  const parts: string[] = [];
  await sessions.deliver(sid, (text) => parts.push(text));
  expect(parts.at(-1)).toContain(ordinary);
  expect(droppedEvidenceWrites()?.lastEvent).toBe("relevance_delivered");
});

test("a message receipt accepts only its own frozen block, once per request", async () => {
  const sessions = epochs();
  const id = await seed(ordinary);
  await sessions.prompt(sid, prompt);
  const request = (await sessions.deliver(sid, () => {}, false)).message!()!;
  const block = request.relevance;
  expect(block).toContain(ordinary);
  await request.confirmRelevance("different block");
  expect(deliveries()).toHaveLength(0);
  sessions.addSessionFact(sid, "late-canary");
  await sessions.deliver(sid, () => {}, false);
  expect(sessions.relevance(sid)).not.toBe(block);
  await Promise.all([
    request.confirmRelevance(block),
    request.confirmRelevance(block),
  ]);
  expect(deliveries()).toHaveLength(1);
  expect(deliveries()[0]).toMatchObject({
    channel: "user",
    ids: id,
    sessionFacts: "0",
  });
});

test("OpenCode confirms user-channel handoff only after mutating outgoing messages", async () => {
  const loaded = await loadPlugin(store.root);
  try {
    const id = await seed(ordinary);
    const message = {
      role: "user",
      id: "u",
      metadata: { ocsiRelevance: "", ocsiRelevanceMessageID: "u" },
      content: [{ type: "text", text: prompt }],
    };
    const context = (messages: unknown[]) =>
      loaded.sessionHooks.context({ sessionID: sid, messages, system: [] });
    // A detached background turn cannot accept a new relevance update.
    await loaded.sessionHooks.prompt({
      sessionID: sid,
      prompt: { text: prompt },
    });
    const detached = [message, { role: "user", id: "notice", content: [] }];
    await context(detached);
    expect(JSON.stringify(detached)).not.toContain(ordinary);
    expect(deliveries()).toHaveLength(0);
    const frozen = [message];
    Object.freeze(frozen);
    await expect(context(frozen)).rejects.toThrow();
    expect(deliveries()).toHaveLength(0);
    const messages = [message];
    await context(messages);
    const wrapped = messages.at(-1)?.content.at(-1)?.text ?? "";
    const block = wrapped.split("\n").slice(1, -1).join("\n");
    expect(block).toContain(ordinary);
    expect(deliveries()).toHaveLength(1);
    expect(deliveries()[0]).toMatchObject({
      channel: "user",
      mode: "block",
      ids: id,
      utf8Bytes: String(new TextEncoder().encode(block).length),
    });
    // A new session can carry the block on the prompt itself, including retries.
    for (let i = 0; i < 2; i++) {
      const retry = [message];
      await loaded.sessionHooks.context({
        sessionID: "fresh",
        messages: retry,
      });
      expect(retry).toHaveLength(1);
      expect(retry[0].content[1].text).toContain(block);
    }
    expect(deliveries().map(({ session, ids }) => [session, ids])).toEqual([
      [sid, id],
      ["fresh", id],
      ["fresh", id],
    ]);
  } finally {
    await loaded.cleanup();
  }
});
