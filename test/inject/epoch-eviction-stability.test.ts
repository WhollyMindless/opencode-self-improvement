// Contract: losing a session's epoch to LRU eviction must not change the
// bytes a rebuild delivers from an unchanged store. The use ledger is global
// mutable telemetry — every adopted rebuild of any session and every recall
// credit moves it — so selection may not read it: injected prefix bytes are
// a pure function of the store and the prompt.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SESSION_CAP } from "../../src/core/lru.ts";
import { resetState } from "../../src/core/state.ts";
import {
  resetSessionScopes,
  rememberSessionDir,
} from "../../src/identity/repokey.ts";
import { createInjectionEpochs } from "../../src/inject/epochs.ts";
import {
  readLedger,
  recordHits,
  resetLedgerCache,
} from "../../src/telemetry/ledger.ts";
import { appendMemory } from "../../src/store/files/append.ts";
import type { Memory } from "../../src/store/model/memory.ts";
import { removeStore } from "../helpers/remove-store.ts";

const SID_A = "ses-evict-stable";
const SID_FOREIGN = "ses-evict-foreign";
const PROMPT = "widget";

let root: string;
let repoA: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "osi-evict-stable-"));
  process.env.OPENCODE_MEMORY_DIR = join(root, "memory");
  resetState();
  resetSessionScopes();
  repoA = join(root, "repo-a");
  mkdirSync(repoA, { recursive: true });
  rememberSessionDir(SID_A, repoA);
});

afterEach(() => {
  resetSessionScopes();
  delete process.env.OPENCODE_MEMORY_DIR;
  removeStore(root);
});

// Six rows that ALL tie on score for the prompt "widget" — one shared
// concept, distinct content, so distinct rendered lines. The epoch selects
// with limit 5, so exactly one row is cut; which one the tie-break chain
// decides, not the score.
async function seedTiedRows(): Promise<string[]> {
  const ts: string[] = [];
  for (let i = 0; i < 6; i++) {
    ts.push(
      await appendMemory({
        type: "pattern",
        scope: "widgets",
        sessionID: SID_A,
        content: `Widget row ${i + 1} rides the gauge calibration.`,
      }),
    );
  }
  ts.sort();
  return ts;
}

describe("epoch loss does not move the delivered bytes", () => {
  test("an evicted session rebuilds byte-identically from an unchanged store", async () => {
    const rows = await seedTiedRows();
    const sessions = createInjectionEpochs({
      budget: 4000,
      frontierBudget: 3600,
      measuredTurns: new Map(),
      forgetUsage: () => {},
      // The real wiring (src/runtime/setup.ts) credits through recordHits.
      noteHits: async (sid, rows, query) => {
        if (!rows.length || !query.trim()) return;
        await recordHits("inject", sid, rows, [query.trim()]);
      },
    });
    const blockOf = async (sid: string): Promise<string> => {
      const pushed: string[] = [];
      await sessions.deliver(sid, (text) => pushed.push(text));
      return pushed
        .filter((t) => t.includes("## Relevant durable memory"))
        .join("\n");
    };

    sessions.touch(SID_A);
    await sessions.prompt(SID_A, PROMPT);
    const before = await blockOf(SID_A);
    expect(before.length).toBeGreaterThan(0);

    // Churn: a foreign recall credits the oldest row through the real ledger
    // path, and the cache expires the way wall-clock does between sessions.
    await recordHits(
      "recall",
      SID_FOREIGN,
      [{ ts: rows[0] } as Memory],
      [PROMPT],
    );
    resetLedgerCache();
    const led = await readLedger();
    expect(led.byRow.has(rows[0]!)).toBe(true);

    // Eviction: SESSION_CAP distinct other sessions push SID_A out.
    for (let i = 0; i < SESSION_CAP + 1; i++)
      sessions.touch(`ses-evict-churn-${i}`);
    sessions.touch(SID_A);
    await sessions.prompt(SID_A, PROMPT);
    const after = await blockOf(SID_A);

    expect(after).toBe(before);
  });
});
