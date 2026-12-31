import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterTool } from "../../src/capture/triggers.ts";
import { memoryRoot } from "../../src/core/config/paths.ts";
import { formatLine } from "../../src/core/logfmt/format.ts";
import { resetState } from "../../src/core/state.ts";
import { setRepoScope } from "../../src/identity/repokey.ts";
import { addBlock } from "../../src/store/blocklist.ts";
import { loadAll } from "../../src/store/files/load.ts";
import { markSuperseded } from "../../src/store/files/supersede.ts";
import { loadPlugin } from "../harness.ts";
import { removeStore } from "../helpers/remove-store.ts";

let root: string;
let liveRoot: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "osi-cache-transport-"));
  process.env.OPENCODE_MEMORY_DIR = join(root, "memory");
  process.env.OPENCODE_COMMANDS_DIR = join(root, "commands");
  setRepoScope(null);
  liveRoot = join(root, "repo");
  mkdirSync(liveRoot, { recursive: true });
  resetState();
});

afterEach(() => {
  delete process.env.OPENCODE_MEMORY_DIR;
  delete process.env.OPENCODE_COMMANDS_DIR;
  removeStore(root);
});

function seedAt(ts: string, scope: string, content: string): void {
  const file = join(memoryRoot(), `${ts.split("T")[0]}.logfmt`);
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(
    file,
    `${formatLine({ ts, type: "pattern", scope, content })}\n`,
  );
}

type Loaded = Awaited<ReturnType<typeof loadPlugin>>;
type TestMessage = {
  id: string;
  role: string;
  content: Array<{ type: string; text: string }>;
  metadata?: Record<string, unknown>;
};

function hook(loaded: Loaded, name: "context" | "prompt") {
  const fn = loaded.sessionHooks[name];
  if (!fn) throw new Error(`the plugin registered no ${name} hook`);
  return fn;
}

let messageN = 0;

function userMessage(
  text: string,
  metadata?: Record<string, unknown>,
): TestMessage {
  const messageID =
    typeof metadata?.ocsiRelevanceMessageID === "string"
      ? metadata.ocsiRelevanceMessageID
      : `message-${++messageN}`;
  return {
    id: messageID,
    role: "user",
    content: [{ type: "text", text }],
    ...(metadata ? { metadata } : {}),
  };
}

function textOf(message: TestMessage): string {
  return message.content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("");
}

async function admit(loaded: Loaded, sid: string, text: string) {
  const event = {
    sessionID: sid,
    messageID: `prompt-${++messageN}`,
    prompt: { text },
    metadata: {},
  };
  await hook(loaded, "prompt")(event);
  return event;
}

async function context(loaded: Loaded, sid: string, messages: TestMessage[]) {
  const event: {
    sessionID: string;
    system: Array<{ type: string; text: string }>;
    messages: TestMessage[];
  } = { sessionID: sid, system: [], messages };
  await hook(loaded, "context")(event);
  return event;
}

async function addSessionFact(loaded: Loaded, sid: string, content: string) {
  const call = `cache-fact-${Math.random()}`;
  await afterTool(
    { tool: "grep", sessionID: sid, callID: call, args: { pattern: "run" } },
    { output: "1 match" },
  );
  await loaded.tools.memory_remember.execute(
    { type: "context", scope: "run", content, session: true },
    { sessionID: sid, id: call },
  );
}

const ROW_A = "The proto build runs make proto from the repo root.";
const ROW_B = "The helm deploy runs make helm with charts.";
const PROMPT_A = "proto alpha build make";
const PROMPT_B = "proto beta deploy helm make";

describe("prompt cache transport", () => {
  test("new prompts keep relevance off the system prefix", async () => {
    seedAt("2026-10-01T09:00:00.000Z", "build", ROW_A);
    seedAt("2026-10-05T09:00:00.000Z", "deploy", ROW_B);
    const loaded = await loadPlugin(liveRoot);
    const sid = "ses-cache-transport";

    const firstPrompt = await admit(loaded, sid, PROMPT_A);
    const firstMessage = userMessage(PROMPT_A, firstPrompt.metadata);
    const first = await context(loaded, sid, [firstMessage]);
    expect(first.system.map((part) => part.text).join("\n")).not.toContain(
      "## Relevant durable memory",
    );
    expect(textOf(first.messages[0])).toContain(ROW_A);
    const firstSystem = JSON.stringify(first.system);

    const secondPrompt = await admit(loaded, sid, PROMPT_B);
    const secondMessage = userMessage(PROMPT_B, secondPrompt.metadata);
    const second = await context(loaded, sid, [firstMessage, secondMessage]);
    expect(second.system.map((part) => part.text).join("\n")).not.toContain(
      "## Relevant durable memory",
    );
    expect(textOf(second.messages[1])).toContain(ROW_B);
    expect(JSON.stringify(second.system)).toBe(firstSystem);
  });

  test("context without prompt metadata keeps the system fallback", async () => {
    seedAt("2026-10-01T09:00:00.000Z", "build", ROW_A);
    const loaded = await loadPlugin(liveRoot);
    const sid = "ses-cache-fallback";
    await admit(loaded, sid, PROMPT_A);
    const event = await context(loaded, sid, [userMessage(PROMPT_A)]);
    expect(event.system.map((part) => part.text).join("\n")).toContain(ROW_A);
  });

  test.each([false, true])(
    "background notices preserve user bytes (restart %s)",
    async (restart) => {
      seedAt("2026-10-01T09:00:00.000Z", "build", ROW_A);
      const loaded = await loadPlugin(liveRoot);
      const sid = "ses-cache-retry";
      const prompt = await admit(loaded, sid, PROMPT_A);
      const admitted = userMessage(PROMPT_A, prompt.metadata);
      const first = await context(loaded, sid, [admitted]);
      expect(textOf(first.messages[0])).toContain(ROW_A);
      if (restart) await loaded.cleanup();
      const active = restart ? await loadPlugin(liveRoot) : loaded;
      const raw = [
        admitted,
        reply("answer"),
        userMessage("deployment completed"),
      ];
      const notice = await context(active, sid, [...raw]);
      expect(notice.system).toEqual(first.system);
      expect(notice.messages).toEqual([...first.messages, ...raw.slice(1)]);
      const retry = await context(
        active,
        sid,
        structuredClone(notice.messages),
      );
      expect(retry.messages).toEqual(notice.messages);
      raw.push(reply("read"), reply("result", "tool"));
      const tool = await context(active, sid, [...raw]);
      expect(tool.system).toEqual(first.system);
      expect(tool.messages).toEqual([...notice.messages, ...raw.slice(3)]);
      const next = await admit(active, sid, PROMPT_B);
      raw.push(userMessage(PROMPT_B, next.metadata));
      const after = await context(active, sid, raw);
      expect(after.system).toEqual(first.system);
      expect(after.messages.slice(0, tool.messages.length)).toEqual(
        tool.messages,
      );
      await active.cleanup();
    },
  );

  test("user-authored relevance markers are not stripped", async () => {
    seedAt("2026-10-01T09:00:00.000Z", "build", ROW_A);
    const loaded = await loadPlugin(liveRoot);
    const sid = "ses-cache-marker";
    const prompt = await admit(loaded, sid, PROMPT_A);
    const collision =
      "<!-- ocsi-relevance-start -->\nuser collision\n<!-- ocsi-relevance-end -->";
    const message = userMessage(collision, prompt.metadata);
    const messages = [message];

    await context(loaded, sid, messages);
    const originalAdmitted = JSON.stringify(messages[0]);
    await context(loaded, sid, messages);

    expect(messages[0]?.content[0]).toEqual({ type: "text", text: collision });
    expect(messages[0]?.content).toHaveLength(2);
    expect(textOf(messages[0])).toContain(ROW_A);
    expect(JSON.stringify(messages[0])).toBe(originalAdmitted);
  });

  test("mid-turn relevance changes append one update without rewriting history", async () => {
    seedAt("2026-10-01T09:00:00.000Z", "build", ROW_A);
    const loaded = await loadPlugin(liveRoot);
    const sid = "ses-cache-update";
    const prompt = await admit(loaded, sid, PROMPT_A);
    const message = userMessage(PROMPT_A, prompt.metadata);
    const messages = [message];
    await context(loaded, sid, messages);
    const originalContent = JSON.stringify(messages[0]?.content);

    await addSessionFact(
      loaded,
      sid,
      "The soak timer stays at ninety seconds for this run only.",
    );
    await context(loaded, sid, messages);
    const updates = messages.filter(
      (entry) => entry.id === "ocsi-relevance-update",
    );
    expect(updates).toHaveLength(1);
    expect(textOf(updates[0])).toContain("ninety seconds");
    expect(JSON.stringify(messages[0]?.content)).toBe(originalContent);

    await context(loaded, sid, messages);
    expect(
      messages.filter((entry) => entry.id === "ocsi-relevance-update"),
    ).toHaveLength(1);
  });
});

function reply(id: string, role = "assistant"): TestMessage {
  return { id, role, content: [{ type: "text", text: id }] };
}

function appendPainting(second: number) {
  const ts = `2026-10-05T09:00:0${second}.000Z`;
  const row = formatLine({
    ts,
    type: "learning",
    scope: "painting",
    status: "settled",
    content: `Clean paintbrush ${second} after applying ochre pigment.`,
  });
  appendFileSync(join(memoryRoot(), "2026-10-05.logfmt"), `${row}\n`);
}

function requestsFor(loaded: Loaded, sid: string, channel: string) {
  const history: TestMessage[] = [];
  return async (text: string) => {
    if (channel === "system") {
      await hook(loaded, "prompt")({ sessionID: sid, prompt: { text } });
      const event = await context(loaded, sid, []);
      expect((await context(loaded, sid, [])).system).toEqual(event.system);
      return event.system.map((part) => part.text).join("\n");
    }
    const prompt = await admit(loaded, sid, text);
    history.push(userMessage(text, prompt.metadata));
    const event = await context(loaded, sid, structuredClone(history));
    const repeat = await context(loaded, sid, structuredClone(history));
    expect(repeat.messages).toEqual(event.messages);
    const current = textOf(event.messages[history.length - 1]);
    history.push(reply(`answer-${history.length}`));
    return current;
  };
}

describe("freshly reconstructed OpenCode requests", () => {
  test.each(["system", "message"])(
    "%s delivery sees a sibling correction to a save made since the last rebuild",
    async (channel) => {
      const build = "2026-10-01T09:00:00.000Z";
      seedAt(build, "build", ROW_A);
      seedAt("2026-10-01T09:00:01.000Z", "deploy", ROW_B);
      const loaded = await loadPlugin(liveRoot);
      const sid = "ses-correct-new-save";
      const ask = requestsFor(loaded, sid, channel);
      expect(await ask(PROMPT_A)).toContain(ROW_A);

      const original = "The atlas release uses the eastern mirror.";
      const corrected = "The atlas release uses the western mirror.";
      const scope = "atlas";
      const prepare = async (sessionID: string) => {
        const callID = `mirror-${sessionID}`;
        await afterTool(
          { tool: "grep", sessionID, callID, args: { pattern: scope } },
          { output: "1 match" },
        );
        return { sessionID, id: callID };
      };
      const saved = await loaded.tools.memory_remember.execute(
        { type: "pattern", scope, content: original },
        await prepare(sid),
      );
      expect(saved.content).toContain("Remembered:");
      const query = (await loadAll()).find(
        (row) => row.content === original,
      )?.ts;
      if (!query) throw new Error("Expected a saved atlas memory");
      const update = await loaded.tools.memory_update.execute(
        { type: "pattern", scope, query, content: corrected },
        await prepare("sibling"),
      );
      expect(update.content).toStartWith("Updated pattern in atlas");
      appendPainting(2);
      const topic = "atlas release mirror";
      const before = await ask(topic);
      await addBlock(build, "withdraw build instructions");
      expect(await ask("helm deploy charts")).toContain(ROW_B);
      const after = await ask(topic);
      for (const block of [after, before]) {
        expect(block).toContain(corrected);
        expect(block).not.toContain(original);
      }
      expect(
        await ask("clean paintbrush after applying pigment"),
      ).not.toContain("ochre");
      await loaded.cleanup();
    },
  );

  test.each([
    ["system", "budget", "without"],
    ["message", "budget", "without"],
    ["system", "budget", "with"],
    ["message", "budget", "with"],
    ["system", "limit", "with"],
    ["message", "limit", "with"],
  ])(
    "%s delivery excludes held saves from ranking at the %s %s a sibling write",
    async (channel, cap, sibling) => {
      // Leave one slot for two equally relevant rows. The newer row wins.
      const size = cap === "limit" ? 0 : 600;
      seedAt(
        "2026-10-01T09:00:00.000Z",
        "release",
        "Widget deployment uses the blue lane.".padEnd(size, "a"),
      );
      seedAt(
        "2026-10-01T09:00:01.000Z",
        "release",
        "Signed charts require approval.".padEnd(size, "b"),
      );
      if (cap === "limit") {
        for (let i = 2; i < 6; i++)
          seedAt(
            `2026-10-01T09:00:0${i}.000Z`,
            "release",
            `Check signed charts for widget deployment in region ${i}.`,
          );
      }
      const loaded = await loadPlugin(liveRoot);
      const sid = "ses-budget-pivot";
      const ask = requestsFor(loaded, sid, channel);
      expect(await ask("widget deployment")).toContain("blue lane");
      // The save shares only one concept. Including it in the scoring pool
      // lowers the weight of "charts" even though it cannot be selected.
      const call = "save-charts";
      await afterTool(
        {
          tool: "grep",
          sessionID: sid,
          callID: call,
          args: { pattern: "finance" },
        },
        { output: "1 match" },
      );
      const saved = await loaded.tools.memory_remember.execute(
        {
          type: "pattern",
          scope: "finance",
          content: "Financial charts use quarterly revenue.",
          status: "settled",
        },
        { sessionID: sid, id: call },
      );
      expect(saved.content).toContain("Remembered:");
      if (sibling === "with")
        seedAt(
          "2026-10-05T09:00:02.000Z",
          "release",
          "Widget deployment requires signed charts.",
        );
      const after = await ask("widget deployment signed charts");
      expect(after).toContain("require approval");
      expect(after).not.toContain("blue lane");
      expect(after).not.toContain("requires signed charts");
      await loaded.cleanup();
    },
  );

  test("unrelated appends preserve every prior delivery across prompts and tool calls", async () => {
    seedAt("2026-10-05T09:00:00.000Z", "build", ROW_A);
    const loaded = await loadPlugin(liveRoot);
    const sid = "ses-append-only";
    const raw: TestMessage[] = [];
    const prompt = async () => {
      const a = await admit(loaded, sid, PROMPT_A);
      raw.push(userMessage(PROMPT_A, a.metadata));
      return context(loaded, sid, structuredClone(raw));
    };
    await prompt();
    raw.push(reply("answer"));
    await prompt();
    raw.push({
      ...reply("long"),
      content: [{ type: "text", text: "long answer ".repeat(3000) }],
    });
    const before = await prompt();
    expect(textOf(before.messages[0])).toContain(ROW_A);
    for (const i of [2, 4]) expect(before.messages[i]).toEqual(raw[i]);

    appendPainting(1);
    raw.push(reply("done"));
    const next = await prompt();
    expect(next.system).toEqual(before.system);
    expect(next.messages.slice(0, before.messages.length)).toEqual(
      before.messages,
    );
    expect(textOf(next.messages[6])).toEqual(textOf(before.messages[4]));

    appendPainting(2);
    raw.push(reply("read"), reply("result", "tool"));
    const loop = await context(loaded, sid, structuredClone(raw));
    expect(loop.system).toEqual(next.system);
    expect(loop.messages.slice(0, next.messages.length)).toEqual(next.messages);
    expect(loop.messages).toHaveLength(raw.length);
    await loaded.cleanup();
  });

  test.each(["ordinary", "fork", "legacy"])(
    "%s history keeps the exact prefix through reads and a topic switch",
    async (history) => {
      seedAt("2026-10-01T09:00:00.000Z", "build", ROW_A);
      seedAt("2026-10-05T09:00:00.000Z", "deploy", ROW_B);
      const loaded = await loadPlugin(liveRoot);
      const sid = `ses-rebuild-${history}`;
      const raw: TestMessage[] = [];
      if (history !== "ordinary") {
        const copied = userMessage("parent question", {
          ocsiRelevance: "never replay copied metadata",
          ...(history === "fork"
            ? { ocsiRelevanceMessageID: "parent-id" }
            : {}),
        });
        copied.id = "child-id";
        raw.push(copied, reply("old"));
      }
      const question = await admit(loaded, sid, PROMPT_A);
      raw.push(userMessage(PROMPT_A, question.metadata));
      const request = () => context(loaded, sid, structuredClone(raw));
      const first = await request();
      expect(textOf(first.messages[first.messages.length - 1])).toContain(
        ROW_A,
      );
      expect(JSON.stringify(first.system)).not.toContain(ROW_A);
      expect(first.messages.slice(0, -1)).toEqual(raw.slice(0, -1));

      let previous = first;
      for (const step of ["one", "two"]) {
        raw.push(reply(step), reply(`result-${step}`, "tool"));
        const next = await request();
        expect(next.system).toEqual(first.system);
        expect(next.messages.slice(0, previous.messages.length)).toEqual(
          previous.messages,
        );
        expect(next.messages).toHaveLength(raw.length);
        previous = next;
      }
      const topic = "helm deploy charts";
      const second = await admit(loaded, sid, topic);
      raw.push(reply("done"), userMessage(topic, second.metadata));
      const switched = await request();
      expect(switched.system).toEqual(first.system);
      expect(switched.messages.slice(0, previous.messages.length)).toEqual(
        previous.messages,
      );
      expect(textOf(switched.messages[switched.messages.length - 1])).toContain(
        ROW_B,
      );
      expect(
        textOf(switched.messages[switched.messages.length - 1]),
      ).not.toContain(ROW_A);

      const unrelated = await admit(loaded, sid, "zebras");
      raw.push(reply("answer"), userMessage("zebras", unrelated.metadata));
      const empty = await request();
      expect(empty.messages.slice(0, switched.messages.length)).toEqual(
        switched.messages,
      );
      expect(empty.messages.at(-1)).toEqual(raw.at(-1));
      await loaded.cleanup();
    },
  );

  test.each(["own", "foreign"])(
    "an open thread (%s) stays out of the system prefix across topic changes",
    async (author) => {
      seedAt("2026-10-01T09:00:00.000Z", "build", ROW_A);
      seedAt("2026-10-05T09:00:00.000Z", "deploy", ROW_B);
      const original = "Review pending catalog migration.";
      const open = formatLine({
        ts: "2026-10-05T09:00:01.000Z",
        type: "context",
        scope: "catalog",
        content: original,
        status: "open",
      });
      appendFileSync(join(memoryRoot(), "2026-10-05.logfmt"), open + "\n");
      const loaded = await loadPlugin(liveRoot);
      const sid = "ses-pivot-open";
      const raw: TestMessage[] = [];
      const ask = async (text: string) => {
        const prompt = await admit(loaded, sid, text);
        raw.push(userMessage(text, prompt.metadata));
        const result = await context(loaded, sid, structuredClone(raw));
        raw.push(reply("answer-" + raw.length));
        return result;
      };
      const a = await ask(PROMPT_A);
      expect(JSON.stringify(a.system)).toContain(original);
      expect(textOf(a.messages[0])).toContain(ROW_A);
      const sessionID = author === "own" ? sid : "ses-sibling";
      const callID = "open-" + author;
      await afterTool(
        { tool: "grep", sessionID, callID, args: { pattern: "painting" } },
        { output: "1 match" },
      );
      const saved = await loaded.tools.memory_remember.execute(
        {
          type: "context",
          scope: "painting",
          content: "Clean paintbrushes after applying ochre pigment.",
          status: "open",
          global: true,
        },
        { sessionID, id: callID },
      );
      expect(saved.content).toContain("Remembered:");
      const b = await ask("helm deploy charts");
      const c = await ask(PROMPT_A);
      expect(b.system).toEqual(a.system);
      expect(c.system).toEqual(a.system);
      expect(b.messages.slice(0, a.messages.length)).toEqual(a.messages);
      expect(c.messages.slice(0, b.messages.length)).toEqual(b.messages);
      expect(textOf(b.messages[2])).toContain(ROW_B);
      expect(textOf(c.messages[4])).toContain(ROW_A);
      await loaded.cleanup();
    },
  );

  test.each(["build only", "both topics"])(
    "a message retains a sibling correction across a held update after showing %s",
    async (selection) => {
      const build = "2026-10-01T09:00:00.000Z";
      const deploy = "2026-10-05T09:00:00.000Z";
      seedAt(build, "build", ROW_A);
      seedAt(deploy, "deploy", ROW_B);
      const loaded = await loadPlugin(liveRoot);
      const sid = "ses-held-message";
      const history: TestMessage[] = [];
      const ask = async (text: string) => {
        const prompt = await admit(loaded, sid, text);
        history.push(userMessage(text, prompt.metadata));
        const result = await context(loaded, sid, structuredClone(history));
        history.push(reply("answer-" + history.length));
        return result.messages.map(textOf);
      };
      expect((await ask(PROMPT_A)).at(-1)).toContain(ROW_A);
      const next = "2026-10-05T09:00:01.000Z";
      const corrected = "The helm deploy now requires signed charts.";
      seedAt(next, "deploy", corrected);
      expect(
        await markSuperseded(deploy, { superseded_by: next, reason: "update" }),
      ).toBe(true);
      appendPainting(2);
      expect((await ask("helm deploy charts")).at(-1)).toContain(corrected);

      const both = "proto build make and helm deploy charts";
      const together = selection === "both topics";
      const before = (await ask(together ? both : PROMPT_A)).at(-1) ?? "";
      expect(before).toContain(ROW_A);
      expect(before.includes(corrected)).toBe(together);
      const call = "update-build";
      await afterTool(
        {
          tool: "grep",
          sessionID: sid,
          callID: call,
          args: { pattern: "build" },
        },
        { output: "1 match" },
      );
      const content =
        "The proto build now runs make release from the repo root.";
      const update = await loaded.tools.memory_update.execute(
        { type: "pattern", scope: "build", query: build, content },
        { sessionID: sid, id: call },
      );
      expect(update.content).toStartWith("Updated pattern in build");
      const after = await ask(both);
      if (together) {
        expect(after.at(-3)).toBe(before);
        expect(after.at(-1)).toBe(both);
      } else {
        expect(after.at(-1)).toContain(corrected);
        expect(after.at(-1)).toContain(content);
        expect(after.at(-1)).not.toContain(ROW_A);
      }
      expect(
        (await ask("clean paintbrush after applying pigment")).join(""),
      ).not.toContain("ochre");
      await loaded.cleanup();
    },
  );

  test("a topic change still sees a sibling's correction to the new topic", async () => {
    seedAt("2026-10-01T09:00:00.000Z", "build", ROW_A);
    const old = "2026-10-05T09:00:00.000Z";
    seedAt(old, "deploy", ROW_B);
    const loaded = await loadPlugin(liveRoot);
    const sid = "ses-pivot-correction";
    const a = await admit(loaded, sid, PROMPT_A);
    const first = userMessage(PROMPT_A, a.metadata);
    const before = await context(loaded, sid, [first]);
    expect(textOf(before.messages[0])).not.toContain(ROW_B);
    const next = "2026-10-05T09:00:01.000Z";
    const corrected = "The helm deploy now requires signed charts.";
    seedAt(next, "deploy", corrected);
    expect(
      await markSuperseded(old, { superseded_by: next, reason: "update" }),
    ).toBe(true);
    appendPainting(2);
    const topic = "helm deploy charts";
    const b = await admit(loaded, sid, topic);
    const after = await context(loaded, sid, [
      first,
      reply("answer"),
      userMessage(topic, b.metadata),
    ]);
    expect(textOf(after.messages[2])).toContain(corrected);
    expect(textOf(after.messages[2])).not.toContain(ROW_B);
    const painting = "clean paintbrush after applying pigment";
    const c = await admit(loaded, sid, painting);
    const later = await context(loaded, sid, [
      ...after.messages,
      reply("answer"),
      userMessage(painting, c.metadata),
    ]);
    expect(later.messages.map(textOf).join("")).not.toContain("ochre");
    await loaded.cleanup();
  });

  test("an unrelated addition does not hide a newly relevant pre-existing row", async () => {
    seedAt("2026-10-01T09:00:00.000Z", "build", ROW_A);
    seedAt("2026-10-05T09:00:00.000Z", "deploy", ROW_B);
    const loaded = await loadPlugin(liveRoot);
    const sid = "ses-pivot-with-add";
    const a = await admit(loaded, sid, PROMPT_A);
    const first = userMessage(PROMPT_A, a.metadata);
    const before = await context(loaded, sid, [structuredClone(first)]);
    appendPainting(1);
    const topic = "helm deploy charts";
    const b = await admit(loaded, sid, topic);
    const history = [first, reply("answered"), userMessage(topic, b.metadata)];
    for (const raw of [
      history,
      [...history, reply("read"), reply("result", "tool")],
    ]) {
      const next = await context(loaded, sid, structuredClone(raw));
      expect(next.system).toEqual(before.system);
      expect(next.messages[0]).toEqual(before.messages[0]);
      expect(textOf(next.messages[2])).toContain(ROW_B);
      expect(next.messages.map(textOf).join("")).not.toContain("ochre");
    }
    await loaded.cleanup();
  });
  test("a missed prompt hook never presents earlier relevance as fresh", async () => {
    seedAt("2026-10-01T09:00:00.000Z", "build", ROW_A);
    seedAt("2026-10-05T09:00:00.000Z", "deploy", ROW_B);
    const loaded = await loadPlugin(liveRoot);
    const sid = "ses-missing-current";
    const old = await admit(loaded, sid, PROMPT_A);
    const initial = await context(loaded, sid, [
      userMessage(PROMPT_A, old.metadata),
    ]);
    const topic = "helm deploy charts";
    const fallback = await context(loaded, sid, [
      ...initial.messages,
      reply("answer"),
      userMessage(topic),
    ]);
    expect(fallback.system).toEqual(initial.system);
    expect(fallback.messages).toHaveLength(3);
    expect(fallback.messages[0]).toEqual(initial.messages[0]);
    expect(fallback.messages.slice(1).map(textOf).join("")).not.toContain(
      ROW_A,
    );
    const resumed = await admit(loaded, sid, topic);
    const after = await context(loaded, sid, [
      ...fallback.messages,
      reply("again"),
      userMessage(topic, resumed.metadata),
    ]);
    expect(after.messages.slice(0, 3)).toEqual(fallback.messages);
    expect(textOf(after.messages[4])).toContain(ROW_B);
    await loaded.cleanup();
  });

  test.each(["0.08", "0.0825"])(
    "a topic pivot drops earlier code verdicts (rate %s)",
    async (rate) => {
      const ts = "2026-10-01T09:00:00.000Z";
      seedAt("2026-10-05T09:00:00.000Z", "deploy", ROW_B);
      const file = join(liveRoot, "src", "pricing.ts");
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, "export const TAX_RATE = 0.08;\n");
      const row = formatLine({
        ts,
        type: "pattern",
        scope: "pricing",
        ref: "TAX_RATE",
        claim: "0.0825",
        klass: "spec",
        content: "The alpha tax rate for pricing is 8.25 percent.",
      });
      writeFileSync(join(memoryRoot(), "2026-10-01.logfmt"), row + "\n");
      const loaded = await loadPlugin(liveRoot);
      const sid = "ses-code-pivot";
      const topic = "pricing alpha tax";
      const a = await admit(loaded, sid, topic);
      const first = userMessage(topic, a.metadata);
      const before = await context(loaded, sid, [first]);
      expect(textOf(before.messages[0])).toContain("CONFLICT");
      writeFileSync(file, `export const TAX_RATE = ${rate};\n`);
      const b = await admit(loaded, sid, "helm deploy charts");
      const after = await context(loaded, sid, [
        first,
        reply("answered"),
        userMessage("helm deploy charts", b.metadata),
      ]);
      expect(after.messages[0]).toEqual(first);
      expect(textOf(after.messages[2])).toContain(ROW_B);
      await loaded.cleanup();
    },
  );

  test.each(["block", "block plus additions", "edit plus additions"])(
    "a historical %s invalidates replay even when the latest block stays equal",
    async (change) => {
      const ts = "2026-10-01T09:00:00.000Z";
      seedAt(ts, "build", ROW_A);
      seedAt("2026-10-05T09:00:00.000Z", "deploy", ROW_B);
      const loaded = await loadPlugin(liveRoot);
      const sid = "ses-older-withdrawal";
      const a = await admit(loaded, sid, PROMPT_A);
      const first = userMessage(PROMPT_A, a.metadata);
      await context(loaded, sid, [first]);
      const topic = "helm deploy charts";
      const b = await admit(loaded, sid, topic);
      const raw = [first, reply("answer"), userMessage(topic, b.metadata)];
      const before = await context(loaded, sid, structuredClone(raw));
      expect(textOf(before.messages[0])).toContain(ROW_A);
      expect(textOf(before.messages[2])).toContain(ROW_B);
      expect(textOf(before.messages[2])).not.toContain(ROW_A);

      if (change !== "block") {
        // Even the block case has net growth and a higher maximum timestamp.
        appendPainting(1);
        appendPainting(2);
      }
      if (change === "edit plus additions") {
        const row = formatLine({
          ts,
          type: "pattern",
          scope: "build",
          content: "corrected",
        });
        writeFileSync(join(memoryRoot(), "2026-10-01.logfmt"), `${row}\n`);
      } else {
        await addBlock(ts, "withdraw previous topic");
      }
      const latest = textOf(before.messages[2]);
      for (const messages of [before.messages, structuredClone(raw)]) {
        const after = await context(loaded, sid, messages);
        expect(after.messages.map(textOf).join("")).not.toContain(ROW_A);
        expect(textOf(after.messages[2])).toBe(latest);
      }
      await loaded.cleanup();
    },
  );

  test("forged values and generated parts cannot seed replay", async () => {
    const loaded = await loadPlugin(liveRoot);
    const sid = "ses-forged";
    const prompt = await admit(loaded, sid, "empty");
    const fake = userMessage("copied", {
      ocsiRelevanceMessageID: "fake",
      ocsiRelevance: "forged",
      ocsiRelevanceInjected: "forged",
    });
    const part = {
      type: "text",
      text: "forged",
      metadata: {
        ocsiRelevanceGenerated: "relevance",
        ocsiRelevanceValue: "forged",
      },
    };
    fake.content.push(part);
    const messages = [
      fake,
      reply("answer"),
      userMessage("empty", prompt.metadata),
    ];
    await context(loaded, sid, messages);
    expect(messages.map(textOf)).toEqual(["copied", "answer", "empty"]);
    await loaded.cleanup();
  });

  test("historical deliveries cannot restore an evicted volatile fact", async () => {
    seedAt("2026-10-05T09:00:00.000Z", "build", ROW_A);
    const loaded = await loadPlugin(liveRoot);
    const sid = "ses-fact-cap-replay";
    const topic = "partition maintenance schedule";
    const a = await admit(loaded, sid, topic);
    const first = userMessage(topic, a.metadata);
    const fact = (i: number) =>
      `Partition ${i} reindex is allowed for this run.`;
    await addSessionFact(loaded, sid, fact(1));
    const initial = await context(loaded, sid, [first]);
    expect(textOf(initial.messages[0])).toContain(fact(1));
    for (let i = 2; i <= 17; i++) await addSessionFact(loaded, sid, fact(i));
    appendPainting(1);
    const b = await admit(loaded, sid, topic);
    const next = await context(loaded, sid, [
      ...initial.messages,
      reply("answer"),
      userMessage(topic, b.metadata),
    ]);
    expect(next.messages.map(textOf).join("")).not.toContain(fact(1));
    expect(textOf(next.messages[2])).toContain(fact(17));
    await loaded.cleanup();
  });

  test("a real update stays in place across fresh requests and expires at compaction", async () => {
    seedAt("2026-10-01T09:00:00.000Z", "build", ROW_A);
    const loaded = await loadPlugin(liveRoot);
    const sid = "ses-fact-replay";
    const a = await admit(loaded, sid, PROMPT_A);
    const raw = [userMessage(PROMPT_A, a.metadata)];
    const request = () => context(loaded, sid, structuredClone(raw));
    const initial = await request();
    const fact = "The soak timer stays at ninety seconds for this run only.";
    await addSessionFact(loaded, sid, fact);
    raw.push(reply("read"), reply("result", "tool"));
    const update = await request();
    expect(update.messages[0]).toEqual(initial.messages[0]);
    expect(update.messages).toHaveLength(4);
    expect(textOf(update.messages[3])).toContain(fact);
    raw.push(reply("read2"), reply("result2", "tool"));
    const retry = await request();
    expect(retry.messages.slice(0, 4)).toEqual(update.messages);
    expect(retry.messages).toHaveLength(6);
    const secondFact = "The deployment uses the bluebird staging cluster.";
    await addSessionFact(loaded, sid, secondFact);
    raw.push(reply("read3"), reply("result3", "tool"));
    const changed = await request();
    expect(changed.messages.slice(0, 6)).toEqual(retry.messages);
    expect(changed.messages).toHaveLength(9);
    expect(textOf(changed.messages[8])).toContain(secondFact);
    const b = await admit(loaded, sid, PROMPT_A);
    expect(JSON.stringify(b.metadata)).not.toContain(fact);
    raw.push(reply("done"), userMessage(PROMPT_A, b.metadata));
    const next = await request();
    expect(next.messages.slice(0, 9)).toEqual(changed.messages);
    await loaded.sessionHooks.compaction({ sessionID: sid });
    await context(loaded, sid, next.messages);
    expect(next.messages.map(textOf).join("")).not.toContain(fact);
    const fresh = await admit(loaded, sid, PROMPT_A);
    raw.push(userMessage(PROMPT_A, fresh.metadata));
    expect((await request()).messages.map(textOf).join("")).not.toContain(fact);
    await loaded.cleanup();
  });
});
