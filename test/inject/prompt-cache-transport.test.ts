import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterTool } from "../../src/capture/triggers.ts";
import { memoryRoot } from "../../src/core/config/paths.ts";
import { formatLine } from "../../src/core/logfmt/format.ts";
import { resetState } from "../../src/core/state.ts";
import { setRepoScope } from "../../src/identity/repokey.ts";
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

  test("retries and synthetic messages preserve user bytes", async () => {
    seedAt("2026-10-01T09:00:00.000Z", "build", ROW_A);
    const loaded = await loadPlugin(liveRoot);
    const sid = "ses-cache-retry";
    const prompt = await admit(loaded, sid, PROMPT_A);
    const admitted = userMessage(PROMPT_A, prompt.metadata);
    const synthetic = userMessage("deployment completed");
    synthetic.id = "ocsi-relevance-update";
    const messages = [admitted, synthetic];
    const originalSynthetic = JSON.stringify(synthetic);

    await context(loaded, sid, messages);
    const originalAdmitted = JSON.stringify(messages[0]);
    await context(loaded, sid, messages);

    expect(messages).toHaveLength(3);
    expect(messages[0]?.content).toHaveLength(1);
    expect(JSON.stringify(messages[0])).toBe(originalAdmitted);
    expect(JSON.stringify(messages[1])).toBe(originalSynthetic);
    const updates = messages.filter(
      (entry) =>
        entry.id === "ocsi-relevance-update" &&
        entry.metadata?.ocsiRelevanceUpdate === true,
    );
    expect(updates).toHaveLength(1);
    expect(textOf(updates[0])).toContain(ROW_A);
  });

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
