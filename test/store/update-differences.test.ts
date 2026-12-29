import { expect, test } from "bun:test";
import { resolveRepo } from "../../src/identity/repokey.ts";
import {
  type AppendMemoryInput,
  appendMemory,
} from "../../src/store/files/append.ts";
import { loadAll } from "../../src/store/files/load.ts";
import { loadPlugin, withTempStore } from "../harness.ts";

const store = withTempStore();
const fields = { type: "context", scope: "planning" };
const content = "Plan to archive warehouse receipts every December";

const cases: [
  string,
  Partial<AppendMemoryInput>,
  string,
  Pick<AppendMemoryInput, "kw" | "status">?,
][] = [
  ["status", { status: "open" }, "status settled vs open"],
  ["issue", { issue: "123" }, "issue - vs 123"],
  ["keywords", { kw: ["archive"] }, "kw [-] vs [archive]"],
  ["files", { files: ["src/index.ts"] }, "files [-] vs [src/index.ts]"],
  ["tags", { tags: ["annual"] }, "tags [-] vs [annual]"],
  ["visibility", { repo: "global" }, "visibility REPO vs global"],
  [
    "path",
    { repoPath: "another-checkout" },
    "repository path visibility differs",
  ],
  [
    "multiple differences",
    { status: "open", issue: "123", kw: ["archive"], tags: ["annual"] },
    "status settled vs open; issue - vs 123; kw [-] vs [archive]; tags [-] vs [annual]",
  ],
  ["matching metadata", {}, ""],
  [
    "matching explicit values",
    { kw: ["archive"], status: "open" },
    "",
    { kw: ["archive"], status: "open" },
  ],
  [
    "different explicit values",
    {},
    "status open vs settled; kw [archive] vs [-]",
    { kw: ["archive"], status: "open" },
  ],
];

for (const [name, changes, reason, overrides] of cases) {
  test(`update collapse with ${name}`, async () => {
    const { key, path } = resolveRepo(store.root);
    const base = { ...fields, repo: key, repoPath: path };
    const target = await appendMemory({
      ...base,
      content: "Plan to rotate service certificates every Monday",
    });
    const survivor = await appendMemory({ ...base, content, ...changes });
    const p = await loadPlugin(store.root);
    try {
      const reply = await p.tools.memory_update.execute(
        { ...fields, query: target, content, ...overrides },
        { sessionID: "writer", id: "update-differences" },
      );
      const rows = await loadAll();
      expect(rows).toHaveLength(2);
      const kept = rows.find((m) => m.ts === survivor);
      const prior = rows.find((m) => m.ts === target);
      expect(kept).toMatchObject({ content });
      expect(kept?.superseded_by).toBeUndefined();
      expect(prior).toBeDefined();
      expect(prior?.superseded_by).toBe(reason ? undefined : survivor);
      if (reason) {
        expect(reply.content).toContain(
          `was NOT retired — the survivor does not carry what this update asked for (${reason.replace("REPO", key)}), and the fold would drop it. Both stay active.`,
        );
      } else {
        expect(reply.content).toContain(`${target} was retired in its favor.`);
      }
    } finally {
      await p.cleanup();
    }
  });
}
