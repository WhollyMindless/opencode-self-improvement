import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { memoryRoot } from "../../src/core/config/paths.ts";
import { setRepoScope } from "../../src/identity/repokey.ts";
import { GATE_ENV } from "../../src/recall/gate.ts";
import { appendMemory } from "../../src/store/files/append.ts";
import { loadPlugin } from "../harness.ts";

const content = "unrelated prose with no shared vocabulary";

async function recall(files: string[], query: string): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), "osi-file-tool-"));
  process.env.OPENCODE_MEMORY_DIR = join(root, "memory");
  delete process.env[GATE_ENV];
  setRepoScope(null);
  mkdirSync(memoryRoot(), { recursive: true });
  let loaded: Awaited<ReturnType<typeof loadPlugin>> | undefined;
  try {
    await appendMemory({ type: "learning", scope: "isolated", content, files });
    loaded = await loadPlugin(root);
    return await loaded.tool.memory_recall!.execute({ query, limit: 5 });
  } finally {
    await loaded?.cleanup();
    setRepoScope(null);
    delete process.env.OPENCODE_MEMORY_DIR;
    delete process.env[GATE_ENV];
    rmSync(root, { recursive: true, force: true });
  }
}

test("registered recall finds a bare basename file key", async () => {
  expect(await recall(["pricing.ts"], "pricing.ts")).toContain(content);
});

test("registered recall scores a longer path against a file key", async () => {
  expect(await recall(["src/pricing.ts"], "/repo/src/pricing.ts")).toContain(
    content,
  );
});

test("registered recall reaches a bare basename from a longer path", async () => {
  expect(await recall(["pricing.ts"], "/repo/src/pricing.ts")).toContain(
    content,
  );
});

test("registered recall normalizes an identical Windows path", async () => {
  expect(
    await recall(["C:\\repo\\src\\pricing.ts"], "C:\\repo\\src\\pricing.ts"),
  ).toContain(content);
});

test("registered recall keeps an unrelated Windows file out", async () => {
  expect(
    await recall(["C:\\repo\\src\\pricing.ts"], "C:\\repo\\src\\other.ts"),
  ).toContain("No matching memories");
});
