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
import { contextualPull } from "../../src/inject/pull.ts";
import {
  fileMatch,
  fileQuery,
  preferExactNames,
} from "../../src/recall/file-match.ts";
import {
  queryConcepts,
  rowConcepts,
  sharedConcepts,
} from "../../src/recall/gate.ts";
import { argText, selectRelevant } from "../../src/recall/relevant.ts";
import { scoreMemories } from "../../src/recall/score.ts";
import { sharedTerms } from "../../src/recall/shared-terms.ts";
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

  for (const path of [
    "django/contrib/admin/filters.py",
    "src/foo+bar.ts",
    "pages/[id].tsx",
  ]) {
    test(`file lookup preserves ${path} without adding a prose concept`, () => {
      const row = fileRow([path]);
      const query = fileQuery(`open ${path}`, [row]);
      expect(fileMatch(query, row.files).token).toBe(path);
      expect(sharedConcepts(row, queryConcepts(path), rowConcepts(row))).toBe(
        0,
      );
    });
  }

  test.each([
    "修复src/pricing.ts的舍入问题",
    "src/pricing.tsを修正して",
    "src/pricing.tsのエラーを修正して",
    "サーバーsrc/pricing.ts",
    "src/pricing.ts를 수정해줘",
    "修复src/pricing.ts的舍入问题。",
    "修复src/pricing.ts.",
    "수정할 파일은 src/pricing.ts입니다.",
    "请修复src/pricing.ts，然后运行测试",
    "src/pricing.tsを修正してください。",
    "src/pricing.ts를, 그리고",
    "修复src/pricing.ts:12",
    "请看：src/pricing.ts的问题",
    "（修复src/pricing.ts）",
  ])(
    "selection and grep pull recognize a path next to prose in %s",
    async (query) => {
      const row = fileRow(["src/pricing.ts"]);
      expect((await selectRelevant(query, 3, [row])).selected).toEqual([row]);
      await appendMemory({
        type: row.type,
        scope: row.scope,
        content: row.content,
        files: row.files,
      });
      const pulled = await contextualPull(
        { tool: "grep", args: { pattern: query } },
        { output: "" },
      );
      expect(pulled.map((m) => m.content)).toEqual([row.content]);
    },
  );

  test.each([
    ["サーバーsrc/pricing.ts", "src/pricing.ts", "pricing.ts"],
    [
      "请 修复packages/core/src/index.ts",
      "packages/core/src/index.ts",
      "src/index.ts",
    ],
  ])(
    "a shorter key cannot hide the path in %s",
    async (query, path, suffix) => {
      const exact = fileRow([path]);
      const fallback = { ...fileRow([suffix]), content: "fallback entry" };
      const rows = [fallback, exact];
      expect((await selectRelevant(query, 1, rows)).selected).toEqual([exact]);
      for (const { type, scope, content, files } of rows)
        await appendMemory({ type, scope, content, files });
      const pulled = await contextualPull(
        { tool: "grep", args: { pattern: query } },
        { output: "" },
      );
      expect(pulled[0]?.content).toBe(exact.content);
    },
  );

  test.each(["../src/pricing.ts", "C:/repo/src/pricing.ts"])(
    "prose recovery cannot shorten an explicit path for %s",
    (file) => {
      const row = fileRow([file]);
      expect(scoreMemories(file + "旧", [row], 3)).toEqual([]);
      expect(scoreMemories(file, [row], 3)).toEqual([row]);
    },
  );

  test.each([
    "open C:src/pricing.ts旧",
    "d:src\\pricing.ts旧",
    "C:旧src/pricing.ts",
  ])("a drive-relative name stays literal in %s", (query) => {
    const row = fileRow(["src/pricing.ts"]);
    expect(scoreMemories(query, [row], 3)).toEqual([]);
  });

  test("read arguments are literal even when they resemble adjacent prose", async () => {
    const row = fileRow(["src/pricing.ts"]);
    await appendMemory({
      type: row.type,
      scope: row.scope,
      content: row.content,
      files: row.files,
    });
    for (const output of ["", "zebra"]) {
      expect(
        await contextualPull(
          { tool: "read", args: { filePath: "旧src/pricing.ts" } },
          { output },
        ),
      ).toEqual([]);
    }
  });

  test("file separators preserve independent evidence", () => {
    const pair = fileRow(["src/a.ts", "lib/b.go"]);
    for (const separator of [" ", ","]) {
      const query = "status src/a.ts" + separator + "lib/b.go tomorrow";
      expect(scoreMemories(query, [pair], 3)).toEqual([pair]);
      expect(sharedTerms(query, pair)).toEqual(
        expect.arrayContaining(["src/a.ts", "lib/b.go"]),
      );
    }
    const query = "fix invoice=src/pricing.ts timeout";
    const row = fileRow(["src/pricing.ts", "pricing.ts"]);
    expect(scoreMemories(query, [row], 3)).toEqual([]);
    const relevant = { ...row, content: "round the invoice once" };
    expect(scoreMemories(query, [relevant], 3)).toEqual([relevant]);
    expect(sharedTerms(query, relevant)).toEqual(
      expect.arrayContaining(["invoice", "src/pricing.ts"]),
    );
  });

  test("adjacent prose requires an unquoted, qualified key", () => {
    const row = fileRow(["pricing.ts", "src/pricing.ts"]);
    for (const query of [
      "pricing.tsを修正して",
      'read "src/pricing.tsを修正して"',
    ]) {
      expect(scoreMemories(query, [row], 3)).toEqual([]);
    }
  });

  test("a stored multilingual path wins over a shorter interpretation", () => {
    const localized = fileRow(["修复src/pricing.ts"]);
    const other = fileRow(["src/pricing.ts"]);
    expect(fileQuery("日本/src/pricing.ts", [other]).whole).toBe(
      "日本/src/pricing.ts",
    );
    for (const query of ["修复src/pricing.ts", "open 修复src/pricing.ts"]) {
      expect(scoreMemories(query, [other, localized], 3)).toEqual([localized]);
    }
  });

  test.each([
    ["open @pkg/pricing.ts旧", "pkg/pricing.ts旧", "@pkg/pricing.ts"],
    ["旧src/pricing.ts", "C:/repo/旧src/pricing.ts", "src/pricing.ts"],
    ["open 旧src/pricing.ts", "mirror/旧src/pricing.ts", "src/pricing.ts"],
    ["src/pricing.ts旧", "C:/repo/src/pricing.ts旧", "src/pricing.ts"],
    ["repo/src/pricing.ts旧", "src/pricing.ts旧", "repo/src/pricing.ts"],
    ["open repo/src/pricing.ts旧", "src/pricing.ts旧", "repo/src/pricing.ts"],
    ["src/pricing.ts旧", "pricing.ts旧", "src/pricing.ts"],
  ])("a suffix match in %s retains %s", (query, file, shorter) => {
    const localized = fileRow([file]);
    const other = fileRow([shorter]);
    expect(scoreMemories(query, [other, localized], 3)).toEqual([localized]);
  });

  test.each([
    "src/pricing.ts旧~",
    "src/pricing.ts旧!x",
    "src/pricing.ts旧;x",
    "x!修复src/pricing.ts",
  ])("punctuation in %s cannot expose a shorter stored key", (name) => {
    const other = fileRow(["src/pricing.ts"]);
    const backup = fileRow([name]);
    expect(scoreMemories("open " + name, [other, backup], 3)).not.toContain(
      other,
    );
  });

  test.each([
    "修复src/pricing.ts!",
    "修复src/pricing.ts? ok",
    "修复src/pricing.ts:12",
  ])("sentence punctuation or a line number can follow %s", (query) => {
    const row = fileRow(["src/pricing.ts"]);
    expect(scoreMemories(query, [row], 3)).toEqual([row]);
  });

  test.each([
    "./旧src/pricing.ts",
    "open ./旧src/pricing.ts",
    ".\\旧src\\pricing.ts",
    "src/pricing.ts旧/",
    "src/pricing.ts旧..",
    "src/pricing.ts旧\\",
    "open src/pricing.ts旧~",
    "修复src/pricing.ts.bak",
    "修复other/pricing.ts",
    "修复src/foo+pricing.ts",
    "修复src/pricing.ts-旧",
    "présrc/pricing.ts",
    "日本/other/pricing.ts",
    "src/pricing.tsé",
  ])("an unrelated name cannot expose a shorter path in %s", (query) => {
    expect(scoreMemories(query, [fileRow(["src/pricing.ts"])], 3)).toEqual([]);
  });

  test("long prompts need agreement outside the file name", () => {
    const row = fileRow(["src/pricing.ts"]);
    const query = "explain src/pricing.ts rounding rules";
    expect(scoreMemories(query, [row], 3)).toEqual([]);
    const relevant = { ...row, content: "Currency rounding uses whole cents." };
    expect(scoreMemories(query, [relevant], 3)).toEqual([relevant]);
  });

  test("pull scoring reaches a bare basename from a longer path", () => {
    const row = fileRow(["pricing.ts"]);
    expect(scoreMemories("/repo/src/pricing.ts", [row], 1)).toEqual([row]);
  });

  test.each([
    "C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\repo\\src\\pricing.ts",
    "C:\\Users\\Alice\\my,proj\\repo\\src\\pricing.ts",
    "C:\\Users\\Alice\\app!\\repo\\src\\pricing.ts",
    "C:\\Users\\Alice\\100%\\repo\\src\\pricing.ts",
    "C:\\Users\\Alice Smith\\repo\\src\\pricing.ts",
    "C:\\Users\\Alice\\Work Projects\\repo\\src\\pricing.ts",
    "C:\\Users\\Alice\\OneDrive - Company\\repo\\src\\pricing.ts",
  ])("a Windows read keeps the entire file argument %s", (filePath) => {
    for (const key of ["src/pricing.ts", "pricing.ts"]) {
      const row = fileRow([key]);
      expect(scoreMemories(argText({ filePath }), [row], 3)).toEqual([row]);
    }
  });

  test("a basename fallback cannot swallow a quoted command's path", () => {
    const row = fileRow(["src/pricing.ts"]);
    const fallback = fileRow(["pricing.ts"]);
    expect(scoreMemories("`cat src/pricing.ts`", [fallback, row], 1)).toEqual([
      row,
    ]);
  });

  test("path evidence counts once and leaves dotted prose available", () => {
    const row = fileRow(["src/pricing.ts"]);
    const node = { ...row, content: "Node.js 22 is required" };
    const stem = { ...row, content: "pricing only" };
    expect(scoreMemories("explain src/pricing.ts Node.js", [node], 1)).toEqual([
      node,
    ]);
    expect(
      scoreMemories("explain src/pricing.ts pricing rules", [stem], 1),
    ).toEqual([]);
    expect(scoreMemories("src/pricing.ts ".repeat(3), [row], 1)).toEqual([row]);
    expect(scoreMemories("the", [fileRow(["docs/the"])], 1)).toEqual([]);
  });

  test("a filename in a short prompt beats a nested path with the same name", () => {
    for (const file of [
      "index.ts",
      "package.json",
      "foo+bar.ts",
      "abc[xyz].tsx",
    ]) {
      const exact = fileRow([file]);
      const nested = { ...fileRow([`apps/web/${file}`]), content: "fix build" };
      expect(scoreMemories(`fix ${file}`, [nested, exact], 1)).toEqual([exact]);
    }
  });

  test("multiple exact filenames keep priority in automatic and pull windows", () => {
    const exact = fileRow(["index.ts"]);
    const second = { ...exact, content: "second exact row" };
    const nested = ["web", "api", "data"].map((dir) => ({
      ...fileRow([`apps/${dir}/index.ts`]),
      content: `fix ${dir} build`,
    }));
    const rows = [...nested, exact, second];
    expect(scoreMemories("fix index.ts", rows, 1)[0]?.files).toEqual([
      "index.ts",
    ]);
    const pull = scoreMemories("fix index.ts", rows, 3);
    expect(pull).toContain(exact);
    expect(pull).toContain(second);
  });

  test("bare filename hits leave stronger prose in place even when words overlap", () => {
    for (const [query, file, content] of [
      [
        "migration package.json",
        "package.json",
        "Database migration timeout retry uses advisory locks",
      ],
      [
        "database migration troubleshooting database-migration.ts",
        "database-migration.ts",
        "database migration troubleshooting uses advisory locks",
      ],
      [
        "why does the user service cache fail in user-service-cache.ts",
        "user-service-cache.ts",
        "user service cache fails when redis evicts keys",
      ],
    ]) {
      const rows = Array.from({ length: 5 }, () => fileRow([file]));
      const answer = { ...fileRow([]), content };
      expect(scoreMemories(query, [...rows, answer], 3)[0]).toBe(answer);
    }
  });

  test("filename priority leaves other filenames and prose in their slots", () => {
    const rows = [
      fileRow(["apps/web/index.ts"]),
      fileRow([]),
      fileRow(["apps/api/config.ts"]),
      fileRow(["index.ts"]),
    ];
    const query = fileQuery("fix index.ts config.ts", rows);
    const hits = rows.map((m) => ({
      m,
      score: 0,
      ...fileMatch(query, m.files),
    }));
    preferExactNames(hits, () => false);
    expect(hits.map((hit) => hit.m)).toEqual([
      rows[3],
      rows[1],
      rows[2],
      rows[0],
    ]);
  });

  test("strong prose on a nested file survives five weaker same-name hits", () => {
    const answer = {
      ...fileRow(["apps/db/index.ts"]),
      content: "database migration timeout retry uses advisory locks",
    };
    const weak = Array.from({ length: 5 }, (_, i) => ({
      ...fileRow(["index.ts"]),
      content: `database reference ${i}`,
    }));
    const query = "why does database migration timeout retry fail in index.ts";
    expect(scoreMemories(query, [...weak, answer], 3)[0]).toBe(answer);
  });

  test("each matching file can supply evidence regardless of stored order", () => {
    for (const files of [
      ["apps/web/other.ts", "index.ts"],
      ["index.ts", "apps/web/other.ts"],
    ]) {
      const row = { ...fileRow(files), content: "index details" };
      expect(scoreMemories("fix other.ts index.ts", [row], 1)).toEqual([row]);
      expect(
        scoreMemories("fix other.ts index.ts", [fileRow(files)], 1),
      ).toEqual([]);
    }
  });

  test("C++ stays searchable as a prose identifier", () => {
    const answer = { ...fileRow([]), content: "Build with C++" };
    expect(scoreMemories("C++", [answer], 1)).toEqual([answer]);
  });

  test("absolute corrections keep their slot in either file order", () => {
    const bare = fileRow(["index.ts"]);
    const paths = ["apps/web/index.ts", "C:/repo/index.ts"];
    for (const files of [paths, [...paths].reverse()]) {
      const newer = {
        ...fileRow(files),
        content: "fix deployment",
        ts: "2026-02-01T00:00:00.000Z",
      };
      expect(scoreMemories("fix index.ts", [bare, newer], 1)).toEqual([newer]);
    }
  });

  test("two-file rows compete on the shared name in either order", () => {
    for (const names of [
      ["index.ts", "other.ts"],
      ["other.ts", "index.ts"],
    ]) {
      const nested = { ...fileRow(["src/index.ts"]), content: "index details" };
      const exact = fileRow(names);
      expect(scoreMemories("other.ts index.ts", [nested, exact], 1)).toEqual([
        exact,
      ]);
      const pair = fileRow(names.map((name) => "src/" + name));
      for (const name of names) {
        const bare = fileRow([name]);
        expect(scoreMemories("other.ts index.ts", [pair, bare], 1)).toEqual([
          bare,
        ]);
      }
    }
  });

  test("overlapping names promote the exact rows before the cutoff", () => {
    const a = fileRow(["alpha.ts"]);
    const b = fileRow(["beta.ts"]);
    const query = "alpha.ts beta.ts";
    for (const keys of [
      ["alpha.ts", "beta.ts"],
      ["beta.ts", "alpha.ts"],
    ]) {
      const pair = fileRow(keys);
      const nested = keys.map((key) => fileRow(["src/" + key]));
      expect(scoreMemories(query, [...nested, pair], 1)).toEqual([pair]);
      const both = fileRow(keys.map((key) => "src/" + key));
      expect(scoreMemories(query, [both, a, b], 2)).toEqual([a, b]);
    }
  });

  test("an absolute-path correction keeps its place in a short window", () => {
    for (const key of ["C:/repo/index.ts", "/repo/index.ts"]) {
      const correction = {
        ...fileRow([key]),
        ts: "2026-02-01T00:00:00.000Z",
        content: "fix index.ts use new deployment command",
      };
      const older = [
        fileRow(["index.ts"]),
        fileRow(["index.ts"]),
        fileRow(["index.ts"]),
      ];
      expect(
        scoreMemories("fix index.ts", [...older, correction], 3),
      ).toContain(correction);
    }
  });

  test("an exact filename breaks a prose tie in a longer query", () => {
    const exact = { ...fileRow(["index.ts"]), content: "export accounts" };
    const nested = { ...exact, files: ["apps/web/index.ts"] };
    expect(
      scoreMemories("export database index.ts", [nested, exact], 1),
    ).toEqual([exact]);
  });

  test("a weak filename match cannot crowd out a strong prose answer", () => {
    const answer = {
      ...fileRow([]),
      content: "database migration timeout retry uses advisory locks",
    };
    for (const key of ["apps/server/index.ts", "index.ts"]) {
      const other = { ...fileRow([key]), content: "export accounts" };
      expect(
        scoreMemories(
          "export database migration timeout retry index.ts",
          [other, answer],
          1,
        ),
      ).toEqual([answer]);
    }
  });

  test("a shared relative path breaks ties without defeating a stronger prose match", () => {
    const answer = {
      ...fileRow([]),
      content: "database migration timeout retry uses advisory locks",
    };
    const rows = ["api", "web", "shop"].map((dir) => ({
      ...fileRow([`apps/${dir}/src/index.ts`]),
      content: `export ${dir}`,
    }));
    expect(
      scoreMemories(
        "export database migration timeout retry src/index.ts",
        [...rows, answer],
        1,
      ),
    ).toEqual([answer]);
  });

  test("punctuation and spaces cannot promote part of a path to an exact hit", () => {
    for (const [term, key, fragment] of [
      ["open src/foo#bar.ts", "src/foo#bar.ts", "bar.ts"],
      ["open app/(group)/page.tsx", "app/(group)/page.tsx", "app"],
      ['read "my docs/notes.md"', "my docs/notes.md", "docs/notes.md"],
      ["src/hello world.ts", "src/hello world.ts", "world.ts"],
      ["@types/widget.ts", "@types/widget.ts", "types/widget.ts"],
    ]) {
      const row = fileRow([key]);
      const other = fileRow([fragment]);
      expect(scoreMemories(term, [other, row], 3)).toEqual([row]);
    }
  });

  test("whole file arguments and path mentions preserve the intended key", () => {
    for (const [query, key] of [
      ["[src/pricing.ts](src/pricing.ts)", "src/pricing.ts"],
      ["src/pricing.ts#L42", "src/pricing.ts"],
      ['fix "src/pricing.ts:42"', "src/pricing.ts"],
      ["@src/pricing.ts", "src/pricing.ts"],
      ["@types/widget.ts", "@types/widget.ts"],
      ["src/pricing.ts...", "src/pricing.ts"],
      ["src/recall/", "src/recall"],
      ["read ./Dockerfile", "Dockerfile"],
      ["README?", "README"],
      ["C:\\\\repo\\\\src\\\\pricing.ts", "C:/repo/src/pricing.ts"],
      ["file:///C:/repo/src/pricing.ts", "C:/repo/src/pricing.ts"],
      ["app/(group)/page.tsx", "app/(group)/page.tsx"],
      [
        "C:\\Work Projects\\repo\\src\\pricing.ts",
        "C:/Work Projects/repo/src/pricing.ts",
      ],
    ]) {
      const row = fileRow([key]);
      expect(scoreMemories(query, [row], 1)).toEqual([row]);
    }
  });

  test("pull scoring normalizes Windows file keys", () => {
    const row = fileRow(["C:\\repo\\src\\pricing.ts"]);
    expect(scoreMemories("C:\\repo\\src\\pricing.ts", [row], 1)).toEqual([row]);
    expect(scoreMemories("read C:/REPO/src/pricing.ts", [row], 1)).toEqual([
      row,
    ]);
    expect(scoreMemories("D:/repo/src/pricing.ts", [row], 1)).toEqual([]);
  });

  test("two distinct qualified keys corroborate each other in a long prompt", () => {
    const row = fileRow(["src/pricing.ts", "lib/cache.go"]);
    const one = fileRow(["src/pricing.ts"]);
    const bare = fileRow(["pricing.ts", "cache.go"]);
    expect(
      scoreMemories("inspect pricing.ts cache.go tomorrow", [bare], 3),
    ).toEqual([]);
    expect(
      scoreMemories(
        "inspect src/pricing.ts lib/cache.go tomorrow",
        [one, row],
        3,
      ),
    ).toEqual([row]);
    expect(
      scoreMemories(
        "inspect ./src/pricing.ts src/pricing.ts tomorrow",
        [row],
        3,
      ),
    ).toEqual([]);
  });

  test("a file URI retains the POSIX root and a recursive glob reaches qualified keys", () => {
    const row = fileRow(["/repo/src/pricing.ts"]);
    expect(scoreMemories("file:///repo/src/pricing.ts", [row], 1)).toEqual([
      row,
    ]);
    expect(scoreMemories("**/pricing.ts", [row], 1)).toEqual([row]);
  });

  test("mixed queries prefer the literal package path over its mention fallback", () => {
    const literal = fileRow(["@types/widget.ts"]);
    const other = fileRow(["types/widget.ts"]);
    expect(scoreMemories("read @types/widget.ts", [other, literal], 1)).toEqual(
      [literal],
    );
  });

  test("a complete relative path beats a basename and preserves Unicode", () => {
    const exact = fileRow(["src/café.ts"]);
    const bare = fileRow(["café.ts"]);
    expect(scoreMemories("/repo/src/café.ts", [bare, exact], 1)).toEqual([
      exact,
    ]);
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

  test("brackets in prose preserve identifiers and do not turn checkboxes into concepts", () => {
    const join = { ...fileRow([]), content: "Join on [db_id]." };
    expect(scoreMemories("db_id", [join], 1)).toEqual([join]);
    const deploy = { ...fileRow([]), content: "[x] update schemas" };
    expect(scoreMemories("[x] deploy", [deploy], 1)).toEqual([]);
  });

  test("a qualified file key must match beyond a shared trailing directory", () => {
    const exact = fileRow(["apps/web/src/index.ts"]);
    const other = fileRow(["apps/server/src/index.ts"]);
    const bare = fileRow(["index.ts"]);
    expect(
      scoreMemories("apps/web/src/index.ts", [other, bare, exact], 3),
    ).toEqual([exact, bare]);
    expect(
      scoreMemories("/repo/apps/web/src/index.ts", [other, exact], 3),
    ).toEqual([exact]);
  });

  test("directory and prose fragments cannot match an extensionless file", () => {
    const row = fileRow(["project/build"]);
    expect(scoreMemories("build/other.ts", [row], 1)).toEqual([]);
    expect(scoreMemories("build failed", [row], 1)).toEqual([]);
    expect(scoreMemories("failed build.", [row], 1)).toEqual([]);
    expect(scoreMemories("project/build", [row], 1)).toEqual([row]);
  });
});
