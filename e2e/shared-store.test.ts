// Independent OpenCode instances and a scripted host share one memory store.
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withTempStore } from "../test/helpers/temp-store.ts";
import { TestHost } from "../test/simulator/host.ts";
import {
  type Fake,
  type Guest,
  loadFailure,
  makeGuest,
  REPO,
  startFake,
  turn,
} from "./support/harness.ts";
import { startServer } from "./support/server.ts";

let fake: Fake;
const guests: Guest[] = [];

beforeAll(async () => {
  fake = await startFake();
});
afterEach(() => {
  for (const g of guests.splice(0))
    rmSync(g.root, { recursive: true, force: true });
});
afterAll(() => fake.stop());

const PROJECT =
  "When azurite deployment reports a stale manifest: rebuild the project manifest using the cobalt queue before retrying the release.";
const GLOBAL =
  "When vermilion tooling reports an expired cache: refresh the shared cache using the saffron command before repeating the operation.";
const PROJECT_UPDATED =
  "When azurite deployment reports a stale manifest: discard the old manifest and rebuild from the indigo archive before retrying the release.";
const GLOBAL_UPDATED =
  "When vermilion tooling reports an expired cache: recreate the cache from the amber catalog before repeating the operation.";
const QUERY =
  "azurite deployment stale manifest and vermilion tooling expired cache";

function call(id: string, tool: string, args: Record<string, unknown>) {
  return {
    tool_calls: [
      {
        id,
        type: "function",
        function: { name: tool, arguments: JSON.stringify(args) },
      },
    ],
  };
}

function guest(): Guest {
  const g = makeGuest(fake, REPO);
  guests.push(g);
  writeFileSync(
    join(g.projDir, "observations.txt"),
    [PROJECT, GLOBAL, PROJECT_UPDATED, GLOBAL_UPDATED].join("\n"),
  );
  return g;
}

function sharedGuests() {
  const writer = guest();
  const peer = guest();
  const outsider = guest();
  // Separate homes, config/data directories, processes and sessions. Only
  // the memory root is shared; the peer also opens the writer's project.
  for (const g of [peer, outsider]) {
    g.memoryDir = writer.memoryDir;
    g.env.OPENCODE_MEMORY_DIR = writer.memoryDir;
  }
  peer.projDir = writer.projDir;
  return { writer, peer, outsider };
}

async function run(
  g: Guest,
  steps: Record<string, unknown>[],
  prompt = QUERY,
  server?: string,
) {
  fake.setSteps({ "SHARE::turn": [...steps, { content: "SHARE-DONE" }] });
  const result = await turn(
    fake,
    g,
    `SHARE::turn ${prompt}`,
    undefined,
    server,
  );
  expect(loadFailure(result)).toBeUndefined();
  expect(result.text()).toInclude("SHARE-DONE");
  expect(result.toolUses.every((use) => use.status === "completed")).toBe(true);
  expect(result.toolUses).toHaveLength(steps.length);
  return result;
}

function readObservations(g: Guest) {
  // A real read grounds settled memories through the normal write gate.
  return call("read", "read", { path: join(g.projDir, "observations.txt") });
}

async function seed(writer: Guest) {
  const result = await run(writer, [
    readObservations(writer),
    call("project", "memory_remember", {
      type: "learning",
      scope: "azurite",
      content: PROJECT,
      status: "settled",
    }),
    call("global", "memory_remember", {
      type: "learning",
      scope: "vermilion",
      content: GLOBAL,
      status: "settled",
      global: true,
    }),
  ]);
  expect(result.outputs("memory_remember")).toEqual([
    "Remembered: learning in azurite",
    "Remembered: learning in vermilion",
  ]);
}

async function recall(g: Guest, server?: string) {
  const result = await run(
    g,
    [call("recall", "memory_recall", { query: QUERY })],
    QUERY,
    server,
  );
  return result.outputs("memory_recall")[0];
}

async function initialDeliveryText() {
  // Inspect what the model received before it could call memory_recall.
  const request = (await fake.requests()).find(
    (body: any) => Array.isArray(body.tools) && body.tools.length > 0,
  );
  expect(request).toBeDefined();
  return (request.messages as { role: string; content: unknown }[])
    .filter((message) => ["system", "developer", "user"].includes(message.role))
    .map((message) => String(message.content))
    .join("\n");
}

describe("Feature: shared memory across harnesses", () => {
  const store = withTempStore({ prefix: "osi-cross-host-" });

  test("Scenario: a live OpenCode peer sees eligible scripted writes but not the author's session fact", async () => {
    const peer = guest();
    const outsider = guest();
    for (const g of [peer, outsider]) {
      g.memoryDir = store.memoryDir;
      g.env.OPENCODE_MEMORY_DIR = store.memoryDir;
    }
    const writer = new TestHost("writer", {
      directory: peer.projDir,
      harness: "simulator",
    });
    const sessionFact =
      "For this azurite deployment only, check the stale manifest on the orchid runner.";
    const server = await startServer(peer);
    try {
      expect(await recall(peer, server.url)).toBe("No memories found");
      await writer.start();
      await writer.ground("author");
      for (const row of [
        { scope: "azurite", content: PROJECT },
        { scope: "vermilion", content: GLOBAL, global: true },
      ]) {
        const result = await writer.invoke("author", "memory_remember", {
          type: "learning",
          status: "settled",
          ...row,
        });
        expect(result.content).toBe(`Remembered: learning in ${row.scope}`);
      }
      const fact = await writer.invoke("author", "memory_remember", {
        type: "context",
        scope: "run",
        content: sessionFact,
        session: true,
      });
      expect(fact.content).toStartWith("Kept for this session only:");
      expect(await writer.request("author", QUERY)).toInclude(sessionFact);
      const sibling = await writer.request("sibling", QUERY);
      expect(sibling).toInclude(PROJECT);
      expect(sibling).not.toInclude(sessionFact);

      const foreign = await run(outsider, [
        call("recall", "memory_recall", { query: QUERY }),
        call("foreign", "memory_forget", {
          type: "learning",
          scope: "azurite",
          reason: "Testing repository isolation",
        }),
      ]);
      for (const text of [
        foreign.outputs("memory_recall")[0],
        await initialDeliveryText(),
      ]) {
        expect(text).not.toInclude(PROJECT);
        expect(text).toInclude(GLOBAL);
        expect(text).not.toInclude(sessionFact);
      }
      expect(foreign.outputs("memory_forget")[0]).toBe(
        "No memories found for learning in azurite",
      );

      // The original server sees both writes even after the foreign deletion attempt.
      const shared = await recall(peer, server.url);
      for (const text of [shared, await initialDeliveryText()]) {
        expect(text).toInclude(PROJECT);
        expect(text).toInclude(GLOBAL);
        expect(text).not.toInclude(sessionFact);
      }
      await run(
        peer,
        [],
        "Explain tessellation in abstract geometry.",
        server.url,
      );
      const unrelated = await initialDeliveryText();
      expect(unrelated).not.toInclude(PROJECT);
      expect(unrelated).not.toInclude(GLOBAL);
      expect(unrelated).not.toInclude(sessionFact);
    } finally {
      try {
        await writer.close();
      } finally {
        await server.stop();
      }
    }
  }, 240_000);
});

describe("Feature: shared memory across independent host instances", () => {
  test("Scenario: project visibility and global visibility still obey selection", async () => {
    const { writer, peer, outsider } = sharedGuests();
    await seed(writer);

    // Same project, new host installation: both rows are eligible for recall
    // and arrive in the initial model request when the prompt selects them.
    const shared = await recall(peer);
    expect(shared).toInclude(PROJECT);
    expect(shared).toInclude(GLOBAL);
    const selected = await initialDeliveryText();
    expect(selected).toInclude(PROJECT);
    expect(selected).toInclude(GLOBAL);

    // Sharing a store does not make every settled row an unconditional prompt.
    await run(peer, [], "Explain tessellation in abstract geometry.");
    const unrelated = await initialDeliveryText();
    expect(unrelated).not.toInclude(PROJECT);
    expect(unrelated).not.toInclude(GLOBAL);

    // An equally relevant prompt from another project can select only global
    // knowledge, through both the tool and automatic injection boundaries.
    const other = await recall(outsider);
    expect(other).not.toInclude(PROJECT);
    expect(other).toInclude(GLOBAL);
    const otherDelivery = await initialDeliveryText();
    expect(otherDelivery).not.toInclude(PROJECT);
    expect(otherDelivery).toInclude(GLOBAL);
  }, 240_000);

  test("Scenario: corrections reach other instances without changing ownership", async () => {
    const { writer, peer, outsider } = sharedGuests();
    await seed(writer);

    const refused = await run(outsider, [
      readObservations(outsider),
      call("foreign", "memory_update", {
        type: "learning",
        scope: "azurite",
        query: "cobalt queue",
        content: PROJECT_UPDATED,
      }),
    ]);
    expect(refused.outputs("memory_update")[0]).toInclude(
      "memory_update blocked: no active learning row in azurite",
    );
    expect(await recall(writer)).toInclude(PROJECT);

    const changed = await run(peer, [
      readObservations(peer),
      call("project", "memory_update", {
        type: "learning",
        scope: "azurite",
        query: "cobalt queue",
        content: PROJECT_UPDATED,
      }),
      call("global", "memory_update", {
        type: "learning",
        scope: "vermilion",
        query: "saffron command",
        content: GLOBAL_UPDATED,
      }),
    ]);
    const updates = changed.outputs("memory_update");
    expect(updates[0]).toStartWith("Updated learning in azurite (superseded ");
    expect(updates[1]).toStartWith(
      "Updated learning in vermilion (superseded ",
    );

    const shared = await recall(writer);
    expect(shared).toInclude(PROJECT_UPDATED);
    expect(shared).toInclude(GLOBAL_UPDATED);
    expect(shared).not.toInclude(PROJECT);
    expect(shared).not.toInclude(GLOBAL);
    const selected = await initialDeliveryText();
    expect(selected).toInclude(PROJECT_UPDATED);
    expect(selected).toInclude(GLOBAL_UPDATED);
    expect(selected).not.toInclude(PROJECT);
    expect(selected).not.toInclude(GLOBAL);

    // Editing a global row inside a project must not make it project-local.
    const other = await recall(outsider);
    expect(other).toInclude(GLOBAL_UPDATED);
    expect(other).not.toInclude(PROJECT_UPDATED);
    expect(other).not.toInclude(GLOBAL);
    const otherDelivery = await initialDeliveryText();
    expect(otherDelivery).toInclude(GLOBAL_UPDATED);
    expect(otherDelivery).not.toInclude(PROJECT_UPDATED);
  }, 240_000);

  test("Scenario: forgetting shared rows removes them from subsequent sessions", async () => {
    const { writer, peer, outsider } = sharedGuests();
    await seed(writer);
    const before = await recall(peer);
    expect(before).toInclude(PROJECT);
    expect(before).toInclude(GLOBAL);

    const refused = await run(outsider, [
      call("foreign", "memory_forget", {
        type: "learning",
        scope: "azurite",
        reason: "Testing repository isolation",
      }),
    ]);
    expect(refused.outputs("memory_forget")[0]).toBe(
      "No memories found for learning in azurite",
    );
    expect(await recall(writer)).toInclude(PROJECT);

    const forgotten = await run(peer, [
      call("project", "memory_forget", {
        type: "learning",
        scope: "azurite",
        reason: "The project procedure was retired",
      }),
      call("global", "memory_forget", {
        type: "learning",
        scope: "vermilion",
        reason: "The general procedure was retired",
      }),
    ]);
    const deletions = forgotten.outputs("memory_forget");
    expect(deletions[0]).toStartWith(
      "Deleted 1 learning memory(s) from azurite.",
    );
    expect(deletions[1]).toStartWith(
      "Deleted 1 learning memory(s) from vermilion.",
    );
    for (const g of [writer, outsider]) {
      expect(await recall(g)).toBe("No memories found");
      const delivery = await initialDeliveryText();
      expect(delivery).not.toInclude(PROJECT);
      expect(delivery).not.toInclude(GLOBAL);
    }
  }, 240_000);
});
