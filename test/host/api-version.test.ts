import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  ADAPTER_API_VERSION,
  assertAdapterApiVersion,
  type MemoryHost,
  setupMemory,
} from "opencode-self-improvement/host";
import {
  ADAPTER_API_VERSION as STATUS_API_VERSION,
  assertAdapterApiVersion as assertStatusApiVersion,
  memoryStatusPaths,
  readStatus,
} from "opencode-self-improvement/status";
import { writeStatus } from "../../src/status/write.ts";
import { withTempStore } from "../helpers/temp-store.ts";

const store = withTempStore();

test("host and status expose the same experimental contract and exact-match check", () => {
  expect(ADAPTER_API_VERSION).toBe("0.1.0");
  expect(STATUS_API_VERSION).toBe("0.1.0");
  expect(() => assertAdapterApiVersion("0.1.0")).not.toThrow();
  expect(() => assertStatusApiVersion("0.1.0")).not.toThrow();
  expect(() => assertStatusApiVersion("0.2.0")).toThrow("Adapter API mismatch");
});

for (const version of [
  "0.0.0",
  "0.2.0",
  "1.0.0",
  "^0.1.0",
  "0.1",
  "",
  undefined,
  null,
  1,
]) {
  test(`setup rejects ${JSON.stringify(version)} before touching any host port or store`, async () => {
    const accessed: PropertyKey[] = [];
    const host = new Proxy({} as MemoryHost, {
      get(_target, key) {
        accessed.push(key);
        if (key === "apiVersion") return version;
        throw new Error(`Unexpected host access: ${String(key)}`);
      },
    });
    await expect(setupMemory(host)).rejects.toThrow("Adapter API mismatch");
    expect(accessed).toEqual(["apiVersion"]);
    expect(existsSync(store.memoryDir)).toBe(false);
  });
}

test("status writers stamp the contract and public readers reject other schemas", async () => {
  const snapshot = {
    apiVersion: "0.2.0",
    at: new Date().toISOString(),
    sessionID: "api-test",
    reason: "first" as const,
    recomputes: 1,
    block: "memory",
    blockChars: 6,
    budget: 1200,
    store: { active: 1, superseded: 0, open: 0, scopes: 1, malformed: 0 },
  };
  await writeStatus(snapshot);
  expect((await readStatus("api-test"))?.apiVersion).toBe("0.1.0");
  expect((await readStatus())?.apiVersion).toBe("0.1.0");
  const paths = memoryStatusPaths();
  for (const apiVersion of [undefined, "0.0.0", "0.2.0", 1]) {
    for (const file of [
      join(paths.status, "api-test.json"),
      join(paths.root, "status.json"),
    ])
      await Bun.write(file, JSON.stringify({ ...snapshot, apiVersion }));
    expect(await readStatus("api-test")).toBeNull();
    expect(await readStatus()).toBeNull();
  }
});
