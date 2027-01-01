import { expect, test } from "bun:test";
import { setRepoScope } from "../../src/identity/repokey.ts";
import { contextualPull } from "../../src/inject/pull.ts";
import { fileQuery } from "../../src/recall/file-match.ts";
import { scoreMemories } from "../../src/recall/score.ts";
import { appendMemory } from "../../src/store/files/append.ts";
import { loadAll } from "../../src/store/files/load.ts";
import { loadPlugin, withTempStore } from "../harness.ts";

const store = withTempStore();

async function seed(file: string, content: string) {
  await appendMemory({
    type: "learning",
    scope: "isolated",
    content,
    files: [file],
  });
}

test("a Windows read preserves a stored key that spans a space", async () => {
  setRepoScope(null);
  const filePath = "C:\\repo\\src\\User Guide\\index.ts";
  await seed("src/User Guide/index.ts", "complete reference");
  await seed("src/User", "unrelated prefix");
  await seed("Guide/index.ts", "unrelated suffix");
  const rows = await loadAll();
  expect(fileQuery(filePath, rows).paths.size).toBe(1);
  const hits = await contextualPull(
    { tool: "read", args: { filePath } },
    { output: "" },
  );
  expect(hits.map((row) => row.content)).toEqual(["complete reference"]);
});

for (const fallback of [false, true]) {
  test.each([
    "C:/repo/src/pricing.ts and src/money.ts",
    "src/money.ts and C:/repo/src/pricing.ts",
    "C:\\repo\\src\\pricing.ts and src\\money.ts",
    "src\\money.ts and C:\\repo\\src\\pricing.ts",
  ])(
    "both Windows file references survive (fallback " + fallback + "): %s",
    async (query) => {
      setRepoScope(null);
      await seed("src/pricing.ts", "correct alpha");
      await seed("src/money.ts", "correct beta");
      if (fallback) await seed("money.ts", "fallback gamma");

      const rows = await loadAll();
      expect(rows).toHaveLength(fallback ? 3 : 2);
      const scored = scoreMemories(query, rows, 3).map((row) => row.content);
      const output = { output: "" };
      await contextualPull({ tool: "grep", args: { pattern: query } }, output);
      const plugin = await loadPlugin(store.root);
      try {
        const recalled = await plugin.tool.memory_recall!.execute({
          query,
          limit: 5,
        });
        for (const expected of ["correct alpha", "correct beta"]) {
          expect(recalled).toContain(expected);
          expect(scored).toContain(expected);
          expect(output.output).toContain(expected);
        }
      } finally {
        await plugin.cleanup();
        setRepoScope(null);
      }
    },
  );
}
