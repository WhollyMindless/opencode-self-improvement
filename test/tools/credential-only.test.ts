import { afterEach, beforeEach, expect, test } from "bun:test";
import { afterTool } from "../../src/capture/triggers.ts";
import { loadAll } from "../../src/store/files/load.ts";
import { isActive } from "../../src/store/model/predicates.ts";
import { loadPlugin, withTempStore } from "../harness.ts";
import { ev, readEvidenceLog } from "../helpers/logfmt.ts";

const store = withTempStore({ prefix: "osi-explicit-save-" });
const token = "sk-" + "synthetic0123456789";
const row = { type: "preference", scope: "release" };
const sessionID = "explicit-save";
let plugin: Awaited<ReturnType<typeof loadPlugin>>;
let calls = 0;

beforeEach(async () => {
  plugin = await loadPlugin(store.root, { autoCapture: false });
  await afterTool(
    {
      tool: "read",
      sessionID,
      callID: "source",
      args: { filePath: "release.md" },
    },
    { output: "Include the build identifier in release notes." },
  );
});
afterEach(async () => {
  await plugin.cleanup();
});

async function call(name: string, args: Record<string, unknown>) {
  const reply = await plugin.tools[name].execute(args, {
    sessionID,
    id: String(++calls),
  });
  expect(reply.content).not.toContain("synthetic0123");
  return reply.content;
}

test("a credential-only update leaves the original row active and writes no replacement", async () => {
  expect(
    await call("memory_remember", {
      ...row,
      content: "Include the build identifier in release notes.",
    }),
  ).toBe("Remembered: preference in release");
  const before = await loadAll();
  expect(before).toHaveLength(1);
  const inputs = [
    token,
    `Bearer ${token}`,
    `Authorization: Bearer ${token}`,
    `API_KEY="${token}"`,
    'password="AbcdefGHIJ1234567890"',
    `  '${token}'  `,
    `${token} ${token}`,
    `${token}, ${token}`,
  ];
  for (const content of inputs) {
    const result = await call("memory_update", {
      ...row,
      query: before[0].ts,
      content,
    });
    expect(result).toContain("Nothing was saved");
    expect(await loadAll()).toEqual(before);
  }
  const evidence = readEvidenceLog();
  expect(ev(evidence, "write_blocked").map((line) => line.reason)).toEqual(
    Array(inputs.length).fill("credential_only"),
  );
  expect(JSON.stringify(evidence)).not.toContain("synthetic0123");
  expect(JSON.stringify(evidence)).not.toContain("AbcdefGHIJ");
  await call("memory_status", {});
});

test("credential-only remembers add neither a durable row nor a session fact", async () => {
  for (const session of [true, false]) {
    const result = await call("memory_remember", {
      ...row,
      session,
      content: token,
    });
    expect(result).toContain("Nothing was saved");
  }
  expect(await loadAll()).toHaveLength(0);
  expect(ev(readEvidenceLog(), "session_scoped")).toHaveLength(0);
  const event = { sessionID, system: [] as Array<{ text: string }> };
  await plugin.sessionHooks.context(event);
  expect(JSON.stringify(event.system)).not.toContain("[redacted]");
});

test("a stale ID cannot turn a refused update into a duplicate or metadata edit", async () => {
  await call("memory_remember", {
    ...row,
    content: "Include the build identifier in release notes.",
  });
  const [first] = await loadAll();
  expect(
    await call("memory_update", {
      ...row,
      query: first.ts,
      content: "[redacted]",
    }),
  ).toStartWith("Updated");
  const before = await loadAll();
  expect(before.filter(isActive)).toHaveLength(1);
  for (const kw of [undefined, ["build"]]) {
    expect(
      await call("memory_update", {
        ...row,
        query: first.ts,
        content: token,
        kw,
      }),
    ).toContain("Nothing was saved");
    expect(await loadAll()).toEqual(before);
  }
});

test("mixed prose, environment references and metadata checks retain their behavior", async () => {
  const mixed = `Release automation uses ${token} for staging.`;
  expect(await call("memory_remember", { ...row, content: mixed })).toBe(
    "Remembered: preference in release",
  );
  const [first] = await loadAll();
  expect(first.content).toBe("Release automation uses [redacted] for staging.");
  const content = "API_KEY=process.env.OPENAI_API_KEY";
  expect(
    await call("memory_update", { ...row, content, kw: [token] }),
  ).toContain("credential_in_metadata");
  expect(await call("memory_update", { ...row, content })).toStartWith(
    "Updated",
  );
  expect((await loadAll()).filter(isActive).map((m) => m.content)).toEqual([
    content,
  ]);
  expect(
    await call("memory_update", { ...row, content: `Staging: ${token}` }),
  ).toStartWith("Updated");
  expect((await loadAll()).filter(isActive).map((m) => m.content)).toEqual([
    "Staging: [redacted]",
  ]);
});
