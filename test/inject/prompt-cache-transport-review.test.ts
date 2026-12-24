import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  injectMetadataRelevance,
  metadataTransport,
} from "../../src/adapters/opencode/relevance.ts";
import { memoryRoot } from "../../src/core/config/paths.ts";
import { formatLine, parseLine } from "../../src/core/logfmt/format.ts";
import { resetState } from "../../src/core/state.ts";
import { setRepoScope } from "../../src/identity/repokey.ts";
import { addBlock } from "../../src/store/blocklist.ts";
import { readStatus } from "../../src/status/write.ts";
import { loadPlugin } from "../harness.ts";
import { removeStore } from "../helpers/remove-store.ts";

type Message = {
  id?: string;
  role?: string;
  content?: unknown;
  metadata?: Record<string, unknown>;
  [key: string]: unknown;
};

function textPart(text: string) {
  return { type: "text", text };
}

function userMessage(
  id: string,
  text: string,
  metadata?: Record<string, unknown>,
): Message {
  return {
    id,
    role: "user",
    content: [textPart(text)],
    ...(metadata ? { metadata } : {}),
  };
}

function admitted(id: string, text: string, relevance: string): Message {
  return userMessage(id, text, {
    ocsiRelevance: relevance,
    ocsiRelevanceMessageID: id,
  });
}

function updates(messages: Message[]): Message[] {
  return messages.filter((message) => message.id === "ocsi-relevance-update");
}

describe("prompt cache transport review regressions", () => {
  test("replaces an adapter update after an assistant message", () => {
    const delivered = new Map<string, string>();
    const messages: Message[] = [admitted("u", "question", "A")];

    injectMetadataRelevance(messages, "A", "s", delivered);
    injectMetadataRelevance(messages, "B", "s", delivered);
    messages.push({
      id: "a",
      role: "assistant",
      content: [textPart("answer")],
    });
    injectMetadataRelevance(messages, "C", "s", delivered);

    expect(updates(messages)).toHaveLength(1);
    expect(
      messages.findIndex((message) => message.id === "ocsi-relevance-update"),
    ).toBe(1);
  });

  test("revalidates generated relevance after a store invalidation", () => {
    const delivered = new Map<string, string>();
    const messages: Message[] = [admitted("u", "question", "A")];
    injectMetadataRelevance(messages, "A", "s", delivered);

    injectMetadataRelevance(messages, "B", "s", delivered, true);

    const outgoing = JSON.stringify(messages[0]?.content);
    expect(outgoing).toContain("B");
    expect(outgoing).not.toContain("A");
    expect(outgoing).toContain("question");
    expect(updates(messages)).toHaveLength(0);
  });

  test("only eligible admitted user messages enable metadata transport", () => {
    expect(
      metadataTransport([
        {
          role: "assistant",
          metadata: { ocsiRelevance: "A" },
          content: [textPart("answer")],
        },
      ]),
    ).toBe(false);
    expect(
      metadataTransport([
        {
          id: "u",
          role: "user",
          metadata: { ocsiRelevance: "A", ocsiRelevanceMessageID: "u" },
          content: "question",
        },
      ]),
    ).toBe(false);
    expect(metadataTransport([admitted("u", "question", "A")])).toBe(true);
    expect(
      metadataTransport([
        userMessage("other", "question", {
          ocsiRelevance: "A",
          ocsiRelevanceMessageID: "u",
        }),
      ]),
    ).toBe(false);
  });

  test("mixed admission metadata keeps the system fallback", () => {
    const eligible = admitted("u", "question", "A");
    const legacy = {
      id: "legacy",
      role: "user",
      content: "question",
      metadata: {
        ocsiRelevance: "B",
        ocsiRelevanceMessageID: "legacy",
      },
    };
    const messages = [eligible, legacy];
    const snapshot = JSON.stringify(messages);

    expect(metadataTransport(messages)).toBe(false);
    injectMetadataRelevance(messages, "B", "s", new Map());

    expect(JSON.stringify(messages)).toBe(snapshot);
  });

  test("user-authored update markers require generated provenance", () => {
    const message = admitted("u", "question", "A");
    const collision = {
      id: "ocsi-relevance-update",
      role: "user",
      metadata: { ocsiRelevanceUpdate: true },
      content: [
        textPart(
          "<!-- ocsi-relevance-update-start -->\nuser collision\n<!-- ocsi-relevance-update-end -->",
        ),
      ],
    };
    const messages = [message, collision];

    injectMetadataRelevance(messages, "A", "s", new Map());

    expect(messages.includes(collision)).toBe(true);
  });

  test("does not rewrite delivered user bytes or marker collisions", () => {
    const collision = {
      type: "text",
      text: "<!-- ocsi-relevance-start -->\nA\n<!-- ocsi-relevance-end -->",
    };
    const message = userMessage("u", "question", {
      ocsiRelevance: "A",
      ocsiRelevanceMessageID: "u",
      ocsiRelevanceInjected: "A",
    });
    message.content = [collision, textPart("tail")];
    const snapshot = JSON.stringify(message);
    const delivered = new Map([["s:u", "A"]]);

    const messages = [message];
    injectMetadataRelevance(messages, "A", "s", delivered);

    expect(JSON.stringify(messages[0])).toBe(snapshot);
  });

  test("does not treat a later system message as a pending prompt", () => {
    const message = admitted("u", "question", "A");
    const snapshot = JSON.stringify(message);
    const messages: Message[] = [
      message,
      { id: "sys", role: "system", content: [textPart("history")] },
    ];

    injectMetadataRelevance(messages, "B", "s", new Map());

    expect(JSON.stringify(messages[0])).toBe(snapshot);
    expect(updates(messages)).toHaveLength(1);
  });

  test("does not resurrect admission relevance after a queued reload", () => {
    const message = admitted("u", "question", "A");
    const messages: Message[] = [
      message,
      { id: "a", role: "assistant", content: [textPart("answer")] },
    ];

    injectMetadataRelevance(messages, "B", "s", new Map());

    expect(messages[0]?.content).toEqual([textPart("question")]);
    expect(updates(messages)).toHaveLength(1);
    expect(JSON.stringify(updates(messages)[0])).toContain("B");
  });

  test("does not append an empty relevance part", () => {
    const message = admitted("u", "question", "A");
    const messages = [message];
    const delivered = new Map<string, string>();

    injectMetadataRelevance(messages, "", "s", delivered);

    expect(messages[0]?.content).toEqual([textPart("question")]);
    expect(updates(messages)).toHaveLength(0);

    injectMetadataRelevance(messages, "B", "s", delivered);
    expect(updates(messages)).toHaveLength(1);
    expect(JSON.stringify(updates(messages)[0])).toContain("B");
  });
});

let root: string;
let liveRoot: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "osi-cache-transport-review-"));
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

function seed(ts: string, content: string): void {
  const file = join(memoryRoot(), `${ts.split("T")[0]}.logfmt`);
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(
    file,
    `${formatLine({ ts, type: "pattern", scope: "security", content })}\n`,
  );
}

function rewrite(ts: string, content: string): void {
  const file = join(memoryRoot(), `${ts.split("T")[0]}.logfmt`);
  const lines = readFileSync(file, "utf8").trimEnd().split("\n");
  const rewritten = lines.map((line) => {
    const fields = parseLine(line);
    return fields?.ts === ts ? formatLine({ ...fields, content }) : line;
  });
  writeFileSync(file, `${rewritten.join("\n")}\n`);
}

async function admit(
  loaded: Awaited<ReturnType<typeof loadPlugin>>,
  sid: string,
  text: string,
  messageID: string,
) {
  const event = { sessionID: sid, messageID, prompt: { text }, metadata: {} };
  const hook = loaded.sessionHooks.prompt;
  if (!hook) throw new Error("the plugin registered no prompt hook");
  await hook(event);
  return event;
}

async function context(
  loaded: Awaited<ReturnType<typeof loadPlugin>>,
  sid: string,
  messages: Message[],
) {
  const event = {
    sessionID: sid,
    system: [] as Array<{ type: string; text: string }>,
    messages,
  };
  const hook = loaded.sessionHooks.context;
  if (!hook) throw new Error("the plugin registered no context hook");
  await hook(event);
  return event;
}

describe("prompt cache transport persisted-state regressions", () => {
  test("removes withdrawn relevance from replayed user messages", async () => {
    const ts = "2026-10-01T09:00:00.000Z";
    const secret = "alpha secret token is sk-old-secret";
    seed(ts, secret);
    const loaded = await loadPlugin(liveRoot);
    const sid = "ses-withdrawn-replay";
    const prompt = await admit(loaded, sid, "find alpha secret", "u");
    const admitted = userMessage("u", "find alpha secret", prompt.metadata);
    const messages = [admitted];
    await context(loaded, sid, messages);

    await addBlock(ts, "withdraw secret");
    const replay = [
      messages[0],
      { id: "a", role: "assistant", content: [textPart("answer")] },
    ];
    await context(loaded, sid, replay);

    const outgoing = replay
      .flatMap((message) =>
        Array.isArray(message.content) ? message.content : [],
      )
      .map((part) => (part as { text?: unknown }).text)
      .join("\n");
    expect(outgoing).not.toContain("sk-old-secret");
  });

  test("rebuilds relevance from the admitted prompt after reload", async () => {
    const ts = "2026-10-01T09:00:00.000Z";
    const before = "alpha guidance uses old instructions";
    const after = "alpha guidance uses corrected instructions";
    seed(ts, before);
    let loaded = await loadPlugin(liveRoot);
    const sid = "ses-reload-relevance";
    const prompt = await admit(loaded, sid, "alpha guidance", "u");
    const admitted = userMessage("u", "alpha guidance", prompt.metadata);
    await context(loaded, sid, [admitted]);
    rewrite(ts, after);
    await loaded.cleanup();

    loaded = await loadPlugin(liveRoot);
    const replay = [
      userMessage("u", "alpha guidance", prompt.metadata),
      { id: "a", role: "assistant", content: [textPart("answer")] },
    ];
    await context(loaded, sid, replay);

    expect(replay[0]?.content).toEqual([textPart("alpha guidance")]);
    expect(updates(replay)).toHaveLength(1);
    expect(JSON.stringify(updates(replay)[0])).toContain(after);
  });

  test("keeps status system bytes separate from user relevance", async () => {
    seed(
      "2026-10-01T09:00:00.000Z",
      "alpha guidance uses corrected instructions",
    );
    const loaded = await loadPlugin(liveRoot);
    const sid = "ses-channel-accounting";
    const prompt = await admit(loaded, sid, "alpha guidance", "u");
    const message = userMessage("u", "alpha guidance", prompt.metadata);
    const event = await context(loaded, sid, [message]);
    const status = await readStatus(sid);
    const systemBytes = event.system.reduce(
      (total, part) => total + part.text.length,
      0,
    );

    expect(status?.block).toContain(
      "alpha guidance uses corrected instructions",
    );
    expect(status?.sectionChars).toBe(systemBytes);
    expect(status?.stats?.cumChars).toBe(status?.block.length);
  });
});
