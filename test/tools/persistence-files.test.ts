// A correction must not kill a row's file keys. memory_update's successor
// carries the target's files forward (the carry-over rule kw already
// follows), and a consolidation keeps the merged row's paths — the union of
// survivor and absorbed — so reading the retired row's file still surfaces
// the memory.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { memoryRoot } from "../../src/core/config/paths.ts";
import { resetState } from "../../src/core/state.ts";
import { setRepoScope } from "../../src/identity/repokey.ts";
import { appendMemory } from "../../src/store/files/append.ts";
import { loadAll } from "../../src/store/files/load.ts";
import { isActive } from "../../src/store/model/predicates.ts";
import { loadPlugin } from "../harness.ts";
import { removeStore } from "../helpers/remove-store.ts";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "osi-persist-files-"));
  process.env.OPENCODE_MEMORY_DIR = join(root, "memory");
  mkdirSync(memoryRoot(), { recursive: true });
  setRepoScope(null);
  resetState();
});
afterEach(() => {
  setRepoScope(null);
  delete process.env.OPENCODE_MEMORY_DIR;
  removeStore(root);
});

function resolveCommands(report: string) {
  return Array.from(
    report.matchAll(
      /resolve: memory_merge_review\(loser="([^"]+)", survivor="([^"]+)", reason="([^"]+)", consolidate=true(?:, expected="([^"]+)")?\)/g,
    ),
    ([, loser, survivor, reason, expected]) => ({
      loser,
      survivor,
      reason,
      consolidate: true,
      expected,
    }),
  );
}

describe("files survive correction surfaces", () => {
  test("memory_update carries the target's files to its successor", async () => {
    const plugin = await loadPlugin(root);
    try {
      const ts = await appendMemory({
        type: "learning",
        scope: "persistence",
        content: "the nightly board sync runs from the repo root",
        status: "open",
        files: ["scripts/sync.sh"],
      });
      const out = await plugin.tools.memory_update!.execute(
        {
          type: "learning",
          scope: "persistence",
          content: "the weekend aquarium filter needs a replacement cartridge",
          query: ts,
        },
        { sessionID: "ses_update_files" },
      );
      expect(out.content).toContain("Updated");
      expect(out.content).not.toContain("blocked");
      expect(out.content).not.toContain("PARTIAL");

      const after = (await loadAll()).filter(isActive);
      expect(after).toHaveLength(1);
      expect(after[0]!.ts).not.toBe(ts);
      expect(after[0]!.content).toBe(
        "the weekend aquarium filter needs a replacement cartridge",
      );
      expect(after[0]!.files).toEqual(["scripts/sync.sh"]);
    } finally {
      await plugin.cleanup();
    }
  });

  test("consolidation keeps the merged row's paths — union of both rows", async () => {
    const plugin = await loadPlugin(root);
    const ctx = { sessionID: "ses_consolidate_files" };
    const A =
      "the arm64 build box compiles the flimflam pipeline with bun build and no extra flags";
    const B =
      "the arm64 build box compiles the flimflam pipeline with bun build without extra flags at all";
    try {
      await appendMemory({
        type: "learning",
        scope: "build",
        status: "settled",
        content: A,
        kw: ["cinnabar"],
        files: ["src/alpha-widget.ts"],
      });
      await appendMemory({
        type: "learning",
        scope: "build",
        status: "settled",
        content: B,
        kw: ["feldspar"],
        files: ["src/beta-gadget.ts"],
      });
      // A logged read per row: the cluster must be measured before it merges.
      for (const [kw, content] of [
        ["cinnabar", A],
        ["feldspar", B],
      ] as const) {
        const out = await plugin.tools.memory_recall!.execute(
          { query: kw },
          ctx,
        );
        expect(out.content).toContain(content);
      }

      const report = await plugin.tools.memory_consolidate!.execute({}, ctx);
      const commands = resolveCommands(report.content);
      expect(commands).toHaveLength(1);
      for (const command of commands)
        await plugin.tools.memory_merge_review!.execute(command, ctx);

      const after = (await loadAll()).filter(isActive);
      expect(after).toHaveLength(1);
      expect(after[0]!.files).toEqual(
        expect.arrayContaining(["src/alpha-widget.ts", "src/beta-gadget.ts"]),
      );
    } finally {
      await plugin.cleanup();
    }
  });
});
