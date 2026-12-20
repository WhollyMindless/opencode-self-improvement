// File references (POC: file-keyed surfacing) — the third retrieval axis.
//
// A row carries the files it is about. When a session touches (reads/greps) a
// file, the query carries the path, and a row whose `files` includes it should
// surface even with ZERO vocabulary overlap between the path and the row's
// prose. Like keywords, file refs are indexed and never rendered — so half of
// these tests pin the OTHER half: a file ref must never reach the model's
// context, cost a character, or forge a line.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { memoryRoot } from "../../src/core/config/paths.ts";
import { setRepoScope } from "../../src/identity/repokey.ts";
import { formatMemory } from "../../src/inject/format.ts";
import {
  queryConcepts,
  rowConcepts,
  sharedConcepts,
} from "../../src/recall/gate.ts";
import { scoreMemories } from "../../src/recall/score.ts";
import { appendMemory } from "../../src/store/files/append.ts";
import { loadAll } from "../../src/store/files/load.ts";
import type { Memory } from "../../src/store/model/memory.ts";
import { MAX_FILES, normalizeFiles } from "../../src/store/model/memory.ts";
import { removeStore } from "../helpers/remove-store.ts";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "osi-files-"));
  process.env.OPENCODE_MEMORY_DIR = join(root, "memory");
  mkdirSync(memoryRoot(), { recursive: true });
  setRepoScope(null);
});

afterEach(() => {
  setRepoScope(null);
  delete process.env.OPENCODE_MEMORY_DIR;
  removeStore(root);
});

describe("files in the store", () => {
  test("a row's file refs round-trip through disk", async () => {
    await appendMemory({
      type: "learning",
      scope: "admin-filters",
      content:
        "the related-object sidebar choices dropped their default sequence; the empty case must fall back",
      files: [
        "django/contrib/admin/filters.py",
        "django/db/models/fields/reverse_related.py",
      ],
    });
    const rows = await loadAll();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.files).toEqual([
      "django/contrib/admin/filters.py",
      "django/db/models/fields/reverse_related.py",
    ]);
  });

  test("normalizeFiles keeps case, splits commas, dedupes, caps", () => {
    expect(
      normalizeFiles([
        "A/b.py",
        "A/b.py",
        "C/d.py, E/f.py",
        "  ",
        "x".repeat(300),
      ]),
    ).toEqual(["A/b.py", "C/d.py", "E/f.py"]);
    const many = Array.from({ length: MAX_FILES + 4 }, (_, i) => `p${i}.py`);
    expect(normalizeFiles(many)).toHaveLength(MAX_FILES);
    expect(normalizeFiles("not-an-array")).toBeUndefined();
    expect(normalizeFiles([])).toBeUndefined();
  });
});

describe("file-keyed surfacing", () => {
  const fileRow = (files: string[]): Memory => ({
    ts: "2026-01-01T00:00:00.000Z",
    type: "learning",
    scope: "isolated",
    content: "unrelated prose with no shared vocabulary",
    status: "settled",
    files,
    file: "",
    index: 0,
  });

  test("a touched file path surfaces the row tagged to it, with no prose overlap", async () => {
    // The row's prose shares ZERO tokens with the path; only `files` links them.
    await appendMemory({
      type: "learning",
      scope: "sidebar-choices",
      content:
        "the related-object sidebar choices dropped their default sequence; the empty case must fall back",
      files: ["django/contrib/admin/filters.py"],
    });
    const rows = await loadAll();
    // Query is the bare path a read/grep would carry — nothing else.
    const hits = scoreMemories("django/contrib/admin/filters.py", rows, 3);
    expect(hits.map((m) => m.scope)).toContain("sidebar-choices");
  });

  test("an unrelated query does NOT surface the row (isolation)", async () => {
    await appendMemory({
      type: "learning",
      scope: "sidebar-choices",
      content:
        "the related-object sidebar choices dropped their default sequence; the empty case must fall back",
      files: ["django/contrib/admin/filters.py"],
    });
    const rows = await loadAll();
    // No path, no shared vocabulary — the row must stay silent.
    const hits = scoreMemories("database migration history squash", rows, 3);
    expect(hits.map((m) => m.scope)).not.toContain("sidebar-choices");
  });

  test("file refs are never rendered into the injected line", async () => {
    await appendMemory({
      type: "learning",
      scope: "sidebar-choices",
      content:
        "the related-object sidebar choices dropped their default sequence; the empty case must fall back",
      files: ["django/contrib/admin/filters.py"],
    });
    const rows = await loadAll();
    const rendered = formatMemory(rows[0]!);
    expect(rendered).not.toContain("filters.py");
    expect(rendered).not.toContain("django/contrib");
  });

  test("a directory-only query does not surface rows keyed to other files", async () => {
    // The reviewer's repro: reading src/other.ts filled all three pull slots
    // with unrelated rows keyed to src/{alpha,bravo,charlie}.ts, because the
    // path's SEGMENTS (src, ts) rode the prose scorer. The path channel is
    // distinct from prose-token matching: only a whole-path match counts.
    await appendMemory({
      type: "learning",
      scope: "alpha",
      content: "the alpha board sync prunes stale items every tuesday",
      files: ["src/alpha.ts"],
    });
    await appendMemory({
      type: "learning",
      scope: "bravo",
      content: "the bravo archive sweep runs from the repo root nightly",
      files: ["src/bravo.ts"],
    });
    await appendMemory({
      type: "learning",
      scope: "charlie",
      content: "the charlie deploy gate waits for the staging flag",
      files: ["src/charlie.ts"],
    });
    const rows = await loadAll();
    const hits = scoreMemories("src/other.ts", rows, 3);
    expect(hits).toHaveLength(0);
  });

  test("explicit recall shares the path channel: a files-only row is admitted on its path", () => {
    // The same path a read carries, matched against a row whose prose shares
    // zero vocabulary — the recall tool's admission gate must see the file
    // key the same way the injection scorer does.
    const row = {
      ts: "2026-01-01T00:00:00.000Z",
      type: "learning",
      scope: "sidebar-choices",
      content:
        "the related-object sidebar choices dropped their default sequence; the empty case must fall back",
      status: "settled",
      files: ["django/contrib/admin/filters.py"],
      file: "",
      index: 0,
    } satisfies Memory;
    const concepts = queryConcepts("django/contrib/admin/filters.py");
    expect(sharedConcepts(row, concepts, rowConcepts(row))).toBeGreaterThan(0);
  });

  test("explicit recall preserves plus in a file-key concept", () => {
    const row = fileRow(["src/foo+bar.ts"]);
    const concepts = queryConcepts("src/foo+bar.ts");
    expect(concepts).toContain("src/foo+bar.ts");
    expect(sharedConcepts(row, concepts, rowConcepts(row))).toBeGreaterThan(0);
  });

  test("explicit recall preserves brackets in a file-key concept", () => {
    const row = fileRow(["pages/[id].tsx"]);
    const concepts = queryConcepts("pages/[id].tsx");
    expect(concepts).toContain("pages/[id].tsx");
    expect(sharedConcepts(row, concepts, rowConcepts(row))).toBeGreaterThan(0);
  });

  test("pull scoring reaches a bare basename from a longer path", () => {
    const row = fileRow(["pricing.ts"]);
    expect(scoreMemories("/repo/src/pricing.ts", [row], 1)).toEqual([row]);
  });

  test("pull scoring normalizes Windows file keys", () => {
    const row = fileRow(["C:\\repo\\src\\pricing.ts"]);
    expect(scoreMemories("C:\\repo\\src\\pricing.ts", [row], 1)).toEqual([row]);
  });

  test("row concepts do not share directory segments between file keys", () => {
    const row = fileRow(["src/alpha.ts"]);
    const concepts = queryConcepts("src/other.ts");
    expect(sharedConcepts(row, concepts, rowConcepts(row))).toBe(0);
  });

  test("pull scoring preserves punctuation in an exact file key", () => {
    const exact = fileRow(["src/foo+bar.ts"]);
    const decoy = fileRow(["src/bar.ts"]);
    expect(scoreMemories("src/foo+bar.ts", [exact, decoy], 5)).toEqual([exact]);
  });

  test("pull scoring preserves brackets in an exact file key", () => {
    const row = fileRow(["pages/[id].tsx"]);
    expect(scoreMemories("pages/[id].tsx", [row], 1)).toEqual([row]);
  });

  test("punctuation cannot create a basename hit", () => {
    const row = fileRow(["src/bar.ts"]);
    expect(scoreMemories("src/foo+bar.ts", [row], 1)).toEqual([]);
  });
});
