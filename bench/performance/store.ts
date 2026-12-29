// A fresh process owns the store, lock hook and selection state.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatLine } from "../../src/core/logfmt/format.ts";
import { selectRelevant } from "../../src/recall/relevant.ts";
import type { MemoryTool } from "../../src/host/contracts.ts";
import type { ToolDeps } from "../../src/tools/deps.ts";
import { register } from "../../src/tools/recall.ts";
import { loadAll } from "../../src/store/files/load.ts";
import {
  markSuperseded,
  clearSuperseded,
} from "../../src/store/files/supersede.ts";
import {
  closeAllLockDatabases,
  setLockAcquiredHook,
} from "../../src/store/lock.ts";

const root = mkdtempSync(join(tmpdir(), "osi-perf-"));
process.env.OPENCODE_MEMORY_DIR = root;
try {
  const target = "2026-01-15T10:00:05.000Z";
  const query = "nightly archive retention";
  for (let d = 1; d <= 30; d++) {
    const day = `2026-01-${String(d).padStart(2, "0")}`;
    const lines = Array.from({ length: 10 }, (_, i) => {
      const ts = `${day}T10:00:0${i}.000Z`;
      return formatLine({
        ts,
        type: "learning",
        scope: "bench",
        content:
          ts === target
            ? "The nightly archive retention period is seven days."
            : `Worker ${d} uses partition ${i} for scheduled batch processing.`,
      });
    });
    writeFileSync(join(root, `${day}.logfmt`), `${lines.join("\n")}\n`);
  }
  const rows = await loadAll();
  if (rows.length !== 300) throw new Error("Expected 300 rows");
  const tools: MemoryTool[] = [];
  // Include the shipped handler and store reads while isolating hit telemetry.
  const deps: Pick<ToolDeps, "toolIds" | "noteHits" | "contradictionSurface"> =
    {
      toolIds: () => ({ sid: "bench", call: "recall" }),
      noteHits: async () => {},
      contradictionSurface: true,
    };
  register({ add: (tool) => tools.push(tool) }, deps as ToolDeps);
  const recall = tools.find((t) => t.name === "memory_recall");
  if (!recall) throw new Error("Expected memory_recall");
  const samples = {
    recall: [] as number[],
    relevance: [] as number[],
    supersede: [] as number[],
  };
  for (let i = 0; i < 23; i++) {
    const start = performance.now();
    const hits = await recall.execute({ query });
    const elapsed = performance.now() - start;
    if (
      !hits.content.includes("seven days") ||
      !hits.content.includes("300 total")
    )
      throw new Error("Expected archive result");
    if (i >= 3) samples.recall.push(elapsed);
  }
  for (let i = 0; i < 23; i++) {
    const start = performance.now();
    const results = [];
    for (let j = 0; j < 10; j++)
      results.push(await selectRelevant(query, 3, rows));
    const elapsed = performance.now() - start;
    if (
      results.some(
        (result) =>
          result.shown[0]?.ts !== target ||
          !result.block.includes("seven days"),
      )
    )
      throw new Error("Expected archive selection");
    if (i >= 3) samples.relevance.push(elapsed);
  }
  for (let i = 0; i < 23; i++) {
    const locks: string[] = [];
    setLockAcquiredHook((file) => locks.push(file));
    const start = performance.now();
    const changed = await markSuperseded(target, {
      superseded_by: "2026-02-01T00:00:00.000Z",
      reason: "updated",
    });
    const elapsed = performance.now() - start;
    setLockAcquiredHook();
    if (
      !changed ||
      locks.length !== 1 ||
      locks[0] !== join(root, "2026-01-15.logfmt") ||
      !(await clearSuperseded(target))
    )
      throw new Error(
        `Expected single-day mutation and reset: ${JSON.stringify(locks)}`,
      );
    if (i >= 3) samples.supersede.push(elapsed);
  }
  console.log(JSON.stringify(samples));
} finally {
  setLockAcquiredHook();
  closeAllLockDatabases();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}
