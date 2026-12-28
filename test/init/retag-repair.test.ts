// The re-tag repair must not leave the
// unsafe original live. Two ways it did:
// (a) an interrupted repair leaves a quarantined twin; the retry's gate write
//     COLLAPSED into that twin and the old code counted it as blocked, so the
//     original stayed unquarantined forever;
// (b) markSuperseded REJECTS (lock contention) and the throw escaped the whole
//     repair instead of reporting a durable partial.
// The mock below is process-wide (Bun caveat, see lock-absent-holder.test.ts):
// it delegates to the real module unless a test arms a ts, and afterEach
// empties the armed set.
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { memoryRoot } from "../../src/core/config/paths.ts";
import { formatLine } from "../../src/core/logfmt/format.ts";
import { removeStore } from "../helpers/remove-store.ts";

const realModule = await import("../../src/store/files/supersede.ts");
const real = { ...realModule };
type BatchEntry = {
  ts: string;
  fields: import("../../src/store/files/supersede.ts").SupersedeFields;
};

const throwOn = new Set<string>();

mock.module("../../src/store/files/supersede.ts", () => ({
  ...real,
  markManySupersededReport: async (
    entries: BatchEntry[],
    durable?: string[],
  ) => {
    for (const e of entries) {
      if (throwOn.delete(e.ts))
        throw new Error("store lock refused (simulated contention)");
    }
    return real.markManySupersededReport(entries, durable);
  },
}));

const { retagQuarantinedRows } = await import("../../src/init/retag.ts");
const { loadAll } = await import("../../src/store/files/load.ts");
const { setRepoScope } = await import("../../src/identity/repokey.ts");
type GateContext = import("../../src/gate/gate.ts").GateContext;

const POISON =
  "The bootstrap script calls eval(config) before the app starts, so env setup runs first.";
const TWIN_TAGS = ["quarantine", "quarantine:dynamic_execute"];

let root: string;
let liveRoot: string;

function seedAt(ts: string, extra: Record<string, unknown> = {}): void {
  const file = join(memoryRoot(), `${ts.split("T")[0]}.logfmt`);
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(
    file,
    `${formatLine({
      ts,
      type: "learning",
      scope: "bootstrap",
      content: POISON,
      ...extra,
    })}\n`,
  );
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "osi-retag-"));
  process.env.OPENCODE_MEMORY_DIR = join(root, "memory");
  process.env.OPENCODE_COMMANDS_DIR = join(root, "commands");
  liveRoot = join(root, "repo");
  mkdirSync(liveRoot, { recursive: true });
  setRepoScope(null);
  throwOn.clear();
});

afterEach(() => {
  setRepoScope(null);
  delete process.env.OPENCODE_MEMORY_DIR;
  removeStore(root);
});

const ctx = (): GateContext => ({
  liveRoot,
  evidenceCalls: [],
  hasGateCheck: true,
  trusted: true,
});

test("a failed command retirement is reported and forced init finishes it", async () => {
  const { runInit } = await import("../../src/init/run.ts");
  const { formatInit } = await import("../../src/init/format.ts");
  const run = (packageManager: string) => {
    writeFileSync(
      join(liveRoot, "package.json"),
      JSON.stringify({ packageManager, scripts: { test: "bun test" } }),
    );
    return runInit({ liveRoot, force: true });
  };
  await run("npm@11");
  const [old] = await loadAll();
  if (!old) throw new Error("Expected initial command");
  throwOn.add(old.ts);
  const partial = await run("bun@1");
  expect(partial).toMatchObject({ written: 1, staleCommands: 1 });
  expect(formatInit(partial)).toContain("/repo-init force");
  const retry = await run("bun@1");
  expect(retry).toMatchObject({ written: 0, collapsed: 1, staleCommands: 0 });
  const rows = await loadAll();
  expect(rows).toHaveLength(2);
  const current = rows.filter((m) => !m.superseded_by);
  expect(current).toHaveLength(1);
  expect(current[0]?.content).toContain('"bun run test"');
  expect(rows.find((m) => m.ts === old.ts)?.superseded_by).toBe(current[0]?.ts);
});

describe("re-tag repair", () => {
  test.each(["promoted", "blocked"])(
    "only drift counts as collateral on a %s repair",
    async (mode) => {
      writeFileSync(
        join(liveRoot, "table_manager.ts"),
        "export function save(config, opts) { return [config, opts]; }\n",
      );
      const stale = "2026-11-01T09:00:00.000Z";
      seedAt(stale, {
        type: "pattern",
        content: "use table_manager.save(opts)",
      });
      seedAt("2026-11-01T10:00:00.000Z", {
        content:
          mode === "blocked"
            ? POISON + " See src/missing.ts for details."
            : POISON,
      });
      const out = await retagQuarantinedRows(ctx());
      expect(out.retagged).toBe(mode === "blocked" ? 0 : 1);
      expect(out.blocked).toBe(mode === "blocked" ? 1 : 0);
      expect(out.collateral).toEqual([stale]);
      expect((await loadAll()).find((m) => m.ts === stale)?.reason).toBe(
        "drift",
      );
    },
  );

  test("clean repair: original retires under its quarantined twin", async () => {
    seedAt("2026-11-01T10:00:00.000Z");
    const out = await retagQuarantinedRows(ctx());
    expect(out.retagged).toBe(1);
    expect(out.blocked).toBe(0);
    expect(out.partial).toBe(0);
    const rows = await loadAll();
    const original = rows.find((r) => r.ts === "2026-11-01T10:00:00.000Z");
    expect(original?.superseded_by).toBeTruthy();
    const active = rows.filter((r) => !r.superseded_by);
    expect(active.length).toBe(1);
    expect(active[0]?.tags).toContain("quarantine");
  });

  test("finding (a): a quarantined twin from an interrupted repair finishes the job", async () => {
    // The interrupted repair: the twin is durable, the retirement was lost.
    seedAt("2026-11-01T10:00:00.000Z");
    seedAt("2026-11-01T10:00:01.000Z", {
      tags: TWIN_TAGS,
      superseded_by: undefined,
    });
    const out = await retagQuarantinedRows(ctx());
    // Old code: retagged=0, blocked=1, and every retry the same — the
    // untagged original stayed injectable forever.
    expect(out.retagged).toBe(1);
    expect(out.blocked).toBe(0);
    const rows = await loadAll();
    const original = rows.find((r) => r.ts === "2026-11-01T10:00:00.000Z");
    expect(original?.superseded_by).toBe("2026-11-01T10:00:01.000Z");
    const active = rows.filter((r) => !r.superseded_by);
    expect(active.length).toBe(1);
    expect(active[0]?.ts).toBe("2026-11-01T10:00:01.000Z");
  });

  test("a missing certificate cannot leave a verification marker after repair", async () => {
    seedAt("2026-11-01T10:00:00.000Z", {
      tags: ["auto-capture", "code-checked"],
      verify: "missing.sh",
    });
    throwOn.add("2026-11-01T10:00:00.000Z");
    expect((await retagQuarantinedRows(ctx())).partial).toBe(1);
    expect((await retagQuarantinedRows(ctx())).retagged).toBe(1);
    expect(await loadAll()).toHaveLength(2);
    const copy = (await loadAll()).find((r) => !r.superseded_by)!;
    expect(copy.tags).toContain("quarantine");
    expect(copy.tags).toContain("auto-capture");
    expect(copy.verify).toBeUndefined();
    expect(copy.tags).not.toContain("code-checked");
  });

  test("a retry skips an incomplete quarantined copy and reuses the complete one", async () => {
    const old = "2026-11-01T10:00:00.000Z";
    const incomplete = "2026-11-01T10:00:01.000Z";
    seedAt(old, {
      files: "src/pricing.ts",
      verify: "check.sh",
      kw: "CacheKey",
    });
    writeFileSync(join(memoryRoot(), "check.sh"), "exit 0\n");
    seedAt(incomplete, { tags: TWIN_TAGS });
    throwOn.add(old);
    expect((await retagQuarantinedRows(ctx())).partial).toBe(1);
    const out = await retagQuarantinedRows(ctx());
    expect(out.retagged).toBe(1);
    expect(out.collateral).toEqual([]);
    const rows = await loadAll();
    const successor = rows.find((r) => r.ts === old)?.superseded_by;
    expect(successor).not.toBe(incomplete);
    const copy = rows.find((r) => r.ts === successor);
    expect(copy?.files).toEqual(["src/pricing.ts"]);
    expect(copy?.verify).toBe("check.sh");
    expect(copy?.kw).toEqual(["cachekey"]);
    expect(copy?.tags).toContain("quarantine");
    expect(rows).toHaveLength(3);
  });

  test("finding (b): a rejecting retirement reports partial, and the retry finishes", async () => {
    seedAt("2026-11-01T10:00:00.000Z");
    throwOn.add("2026-11-01T10:00:00.000Z");
    // Old code: the throw escaped retagQuarantinedRows and memory_init
    // reported nothing about the twin that WAS written.
    const out = await retagQuarantinedRows(ctx());
    expect(out.retagged).toBe(0);
    expect(out.partial).toBe(1);
    expect(out.failures.length).toBe(1);
    expect(out.failures[0]).toContain("simulated contention");
    // The unsafe state is real after this run: twin durable, original live.
    const mid = await loadAll();
    expect(mid.filter((r) => !r.superseded_by).length).toBe(2);
    // Retry with no contention: the collapse path retires the original.
    const retry = await retagQuarantinedRows(ctx());
    expect(retry.retagged).toBe(1);
    const rows = await loadAll();
    const original = rows.find((r) => r.ts === "2026-11-01T10:00:00.000Z");
    expect(original?.superseded_by).toBeTruthy();
    expect(rows.filter((r) => !r.superseded_by).length).toBe(1);
  });

  test("a clean row is scanned and left untouched", async () => {
    seedAt("2026-11-01T10:00:00.000Z", { content: "Tests run bun test." });
    const out = await retagQuarantinedRows(ctx());
    expect(out.scanned).toBe(1);
    expect(out.retagged).toBe(0);
    expect(out.blocked).toBe(0);
    const rows = await loadAll();
    expect(rows.length).toBe(1);
    expect(rows[0]?.superseded_by).toBeUndefined();
  });
});
