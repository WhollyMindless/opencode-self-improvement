import { expect, test } from "bun:test";
import { setRepoScope } from "../../src/identity/repokey.ts";
import { contextualPull } from "../../src/inject/pull.ts";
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

test.each([
  "C:\\Users\\Alice Smith\\RUNNER~1\\repo\\src\\pricing.ts",
  "C:\\Users\\Alice Smith\\my,proj\\repo\\src\\pricing.ts",
  "C:\\Users\\Alice Smith!\\src\\pricing.ts",
  "C:\\Users\\Alice Smith\\src\\pricing.ts",
])("a single read keeps its checkout prefix intact in %s", async (filePath) => {
  setRepoScope(null);
  await seed("Users/Alice", "unrelated prefix");
  await seed("src/pricing.ts", "correct row");
  const hits = await contextualPull(
    { tool: "read", args: { filePath } },
    { output: "" },
  );
  expect(hits.map((row) => row.content)).toEqual(["correct row"]);
});

test.each([" and ", ", ", "; "])(
  "a read treats %s inside a directory as literal",
  async (separator) => {
    setRepoScope(null);
    const filePath = "C:\\repo\\src\\User" + separator + "Guide\\index.ts";
    await seed("index.ts", "correct fallback");
    await seed("src/User", "unrelated prefix");
    await seed("Guide/index.ts", "unrelated suffix");
    for (const output of ["", "ok"]) {
      const hits = await contextualPull(
        { tool: "read", args: { filePath } },
        { output },
      );
      expect(hits.map((row) => row.content)).toEqual(["correct fallback"]);
    }
  },
);

test("a read still searches the output after a literal Windows path", async () => {
  setRepoScope(null);
  await seed("src/pricing.ts", "argument match");
  await seed("src/money.ts", "output match");
  const hits = await contextualPull(
    { tool: "read", args: { filePath: "C:/repo/src/pricing.ts" } },
    { output: "src/money.ts" },
  );
  expect(hits.map((row) => row.content)).toEqual([
    "argument match",
    "output match",
  ]);
});

test("a Windows query preserves a stored key spanning a list separator", async () => {
  setRepoScope(null);
  const filePath = "C:\\repo\\src\\User and Guide\\index.ts";
  await seed("src/User and Guide/index.ts", "complete reference");
  await seed("src/User", "unrelated prefix");
  await seed("Guide/index.ts", "unrelated suffix");
  const hits = scoreMemories(filePath, await loadAll(), 3);
  expect(hits.map((row) => row.content)).toEqual(["complete reference"]);
});

for (const fallback of [false, true]) {
  test.each([
    "C:/repo/src/pricing.ts and src/money.ts",
    "src/money.ts and C:/repo/src/pricing.ts",
    "C:\\repo\\src\\pricing.ts and src\\money.ts",
    "src\\money.ts and C:\\repo\\src\\pricing.ts",
    "C:/repo/src/pricing.ts, src/money.ts",
    "C:\\Users\\Jane Doe\\repo\\src\\pricing.ts and src\\money.ts",
    "C:\\repo\\src\\pricing\\index.ts and lib\\money\\index.ts",
    "lib\\money\\index.ts and C:\\repo\\src\\pricing\\index.ts",
  ])(
    "both Windows file references survive (fallback " + fallback + "): %s",
    async (query) => {
      setRepoScope(null);
      const sharedName = query.includes("index.ts");
      await seed(
        sharedName ? "src/pricing/index.ts" : "src/pricing.ts",
        "correct alpha",
      );
      await seed(
        sharedName ? "lib/money/index.ts" : "src/money.ts",
        "correct beta",
      );
      if (fallback)
        await seed(sharedName ? "index.ts" : "money.ts", "fallback gamma");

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
