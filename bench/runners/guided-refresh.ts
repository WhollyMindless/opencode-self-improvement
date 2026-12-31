// Run locally with bun bench/runners/guided-refresh.ts. Time only the
// post-write refresh, including the status work it awaits. The append models
// a new guided row. Edits exercise changed blocks even when additions freeze.
import { strict as assert } from "node:assert";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatLine } from "../../src/core/logfmt/format.ts";
import { resetState } from "../../src/core/state.ts";
import {
  rememberSessionDir,
  resetSessionScopes,
  resolveRepo,
} from "../../src/identity/repokey.ts";
import { createInjectionEpochs } from "../../src/inject/epochs.ts";
import { sharedTerms } from "../../src/recall/shared-terms.ts";
import { readStatus } from "../../src/status/write.ts";
import { closeAllLockDatabases } from "../../src/store/lock.ts";
import {
  recordHits,
  resetHitThrottle,
  resetLedgerCache,
} from "../../src/telemetry/ledger.ts";

type Change = "stable" | "append" | "edit A" | "edit both";
const prompt = "warehouse release lookup for dispatch";
const names = ["ALPHA", "BRAVO"];

function row(i: number, repo: string, content: string, guided = true) {
  return `${formatLine({
    ts: new Date(Date.UTC(2026, 0, 15, 0, 0, i)).toISOString(),
    type: "pattern",
    scope: "warehouse",
    repo,
    content,
    ...(guided ? { tags: "user-guided" } : {}),
  })}\n`;
}

const background = Array.from({ length: 200 }, (_, i) =>
  row(
    i,
    "global",
    `Inventory batch ${i} uses the shipment index in zone ${i}.`,
    false,
  ),
).join("");

async function sample(count: number, change: Change) {
  const root = mkdtempSync(join(tmpdir(), "osi-guided-"));
  try {
    process.env.OPENCODE_MEMORY_DIR = root;
    process.env.OPENCODE_COMMANDS_DIR = join(root, "commands");
    resetState();
    resetSessionScopes();
    resetHitThrottle();
    resetLedgerCache();
    const dirs = names.map((name) => join(root, name));
    for (const dir of dirs) mkdirSync(dir);
    const file = join(root, "2026-01-15.logfmt");
    const initial =
      background +
      dirs
        .map((dir, i) =>
          row(
            200 + i,
            resolveRepo(dir).key,
            `Warehouse release lookup uses ${names[i]} for dispatch.`,
          ),
        )
        .join("");
    writeFileSync(file, initial);
    const sessions = createInjectionEpochs({
      budget: 1200,
      frontierBudget: 3600,
      measuredTurns: new Map(),
      async noteHits(sid, rows, query) {
        const terms = new Set(rows.flatMap((m) => sharedTerms(query, m)));
        await recordHits("inject", sid, rows, [...terms]);
      },
    });
    const ids = Array.from({ length: count }, (_, i) => `reader-${i}`);
    const before = new Map<string, string>();
    for (const [i, sid] of ids.entries()) {
      rememberSessionDir(sid, dirs[i % 2]);
      sessions.touch(sid);
      await sessions.prompt(sid, prompt);
      const block = sessions.relevance(sid);
      assert(block.includes(names[i % 2]));
      before.set(sid, block);
    }
    if (change === "append") {
      appendFileSync(
        file,
        row(
          202,
          "global",
          "Warehouse dispatch requires a NEWPASS release code.",
        ),
      );
    } else if (change !== "stable") {
      const edited = initial.replace("ALPHA", "ALPHA NEWPASS");
      writeFileSync(
        file,
        change === "edit A" ? edited : edited.replace("BRAVO", "BRAVO NEWPASS"),
      );
    }

    const start = performance.now();
    const refreshed = await sessions.refreshAll();
    const ms = performance.now() - start;

    assert.equal(refreshed.length, count);
    for (const [i, sid] of ids.entries()) {
      const changed =
        change === "edit both" || (change === "edit A" && i % 2 === 0);
      const block = sessions.relevance(sid);
      assert(
        block.includes(names[i % 2]) && !block.includes(names[1 - (i % 2)]),
      );
      assert.equal(block.includes("NEWPASS"), changed);
      if (!changed) assert.equal(block, before.get(sid));
      assert.equal((await readStatus(sid))?.block, block);
    }
    if (change === "append") {
      // A no-op append would also leave the old readers frozen.
      rememberSessionDir("fresh", dirs[0]);
      await sessions.prompt("fresh", prompt);
      assert(sessions.relevance("fresh").includes("NEWPASS"));
    }
    return ms;
  } finally {
    closeAllLockDatabases();
    rmSync(root, { recursive: true, force: true });
  }
}

console.log(
  `Bun ${Bun.version} on ${process.platform}/${process.arch}, 202 initial rows, 1 warmup + 11 samples`,
);
for (const count of [1, 4, 12]) {
  for (const change of ["stable", "append", "edit A", "edit both"] as const) {
    if (count === 1 && change === "edit A") continue;
    await sample(count, change);
    const times: number[] = [];
    for (let i = 0; i < 11; i++) times.push(await sample(count, change));
    times.sort((a, b) => a - b);
    console.log(
      `${count} sessions, ${change}: median ${times[5].toFixed(2)} ms`,
    );
  }
}
