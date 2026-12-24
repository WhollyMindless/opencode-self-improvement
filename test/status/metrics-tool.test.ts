//in the real wiring: memory_status must carry the store's own numbers, and
// they must agree with what is actually on disk.
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  test,
} from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evidenceDir, memoryRoot } from "../../src/core/config/paths.ts";
import { resetState } from "../../src/core/state.ts";
import { captureLagLines } from "../../src/status/metrics.ts";
import { appendMemory } from "../../src/store/files/append.ts";
import { recordCaptureLag } from "../../src/telemetry/record.ts";
import { loadPlugin } from "../harness.ts";
import { removeStore } from "../helpers/remove-store.ts";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "osi-metrics-"));
  process.env.OPENCODE_MEMORY_DIR = join(root, "memory");
  mkdirSync(memoryRoot(), { recursive: true });
  resetState();
});

afterEach(() => {
  setSystemTime();
  delete process.env.OPENCODE_MEMORY_DIR;
  removeStore(root);
});

describe("self-metrics through the tool", () => {
  test("a one-day scan reads both UTC dates newest first", async () => {
    mkdirSync(evidenceDir(), { recursive: true });
    for (const date of ["2026-11-30", "2026-12-01", "2026-12-02"])
      writeFileSync(join(evidenceDir(), `${date}.logfmt`), `day=${date}\n`);
    const now = Date.parse("2026-12-02T00:00:00.000Z");
    expect(await captureLagLines(1, now)).toEqual([
      "day=2026-12-02",
      "day=2026-12-01",
    ]);
    expect(await captureLagLines(0.5, now)).toEqual([
      "day=2026-12-02",
      "day=2026-12-01",
    ]);
    expect(await captureLagLines(0, now)).toEqual([]);
    expect(await captureLagLines(Infinity, now)).toEqual([]);
  });

  test("the rolling window includes the cutoff in the oldest UTC file", async () => {
    setSystemTime(new Date("2026-12-23T12:00:00.000Z"));
    const p = await loadPlugin(process.cwd());
    try {
      const day = "2026-11-23";
      // Keep lag and cost on a separate session so the start stays unmatched.
      const sample = (time: string, sid: string, lag: number) => [
        `ev=auto_capture_start ts=${day}T${time}Z sid=${sid} trigger=turn`,
        `ev=capture_lag ts=${day}T${time}Z session=other lag=${lag} outcome=empty`,
        `ev=capture_cost ts=${day}T${time}Z session=other prompt_chars=400 text_chars=0`,
      ];
      writeFileSync(
        join(evidenceDir(), `${day}.logfmt`),
        [
          ...sample("11:59:59.999", "stale", 9000),
          ...sample("12:00:00.000", "current", 4200),
          // STORE and HARNESS ACTIVITY must agree on which rows belong.
          "ev=capture_lag session=other lag=9000 outcome=empty",
          "ev=capture_cost session=other prompt_chars=400 text_chars=0",
          "",
        ].join("\n"),
      );
      writeFileSync(
        join(evidenceDir(), "2026-12-23.logfmt"),
        [
          "ev=capture_lag ts=2026-12-23T12:00:00.001Z session=other lag=8000 outcome=empty",
          "ev=capture_cost ts=2026-12-23T12:00:00.001Z session=other prompt_chars=400 text_chars=0",
          "",
        ].join("\n"),
        { flag: "a" },
      );
      const report = (await p.tools.memory_status.execute({})).content;
      expect(report).toContain("1 cut pass in the window");
      expect(report).toContain(
        "oldest observed record 2026-11-23T12:00:00.000Z",
      );
      expect(report).toContain("capture lag p50 4.2 s / p95 4.2 s");
      expect(report).toContain("capture ~100 tok est. over 1 call (");
      expect(report).toContain("observed captures 1; ~100 tokens");
    } finally {
      await p.cleanup();
    }
  });

  test("the report sizes the store, states growth, and names its capture lag", async () => {
    const p = await loadPlugin(process.cwd());
    await appendMemory({
      type: "pattern",
      scope: "build",
      content:
        "run bun test from the repo root to execute the whole suite before pushing",
      status: "settled",
    });
    await appendMemory({
      type: "learning",
      scope: "api",
      content:
        "the ingest endpoint returns 202 and reconciles later, never 200 inline",
      status: "open",
    });
    await recordCaptureLag("ses_x", 4200, "candidates");

    const rep = await p.tools.memory_status!.execute({});
    // Every active row is priced, in bytes, and the average follows from it.
    expect(rep.content).toContain(" B total · ");
    expect(rep.content).toMatch(/\d+ B total · \d+ B per row/);
    // Growth is stated over the trailing window.
    expect(rep.content).toContain("rows/day (30d)");
    // Capture latency comes from evidence, in a unit a human reads.
    expect(rep.content).toContain("capture lag p50 4.2 s / p95 4.2 s");
    // Nothing has been recalled in this root: the dead weight is the store.
    expect(rep.content).toContain("never retrieved 2 (100%)");
  });
});
