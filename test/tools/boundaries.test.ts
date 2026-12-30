// Input boundaries (zod, src/schema.ts). Three contracts pinned here:
// (1) WIRE: the JSON Schema handed to the host/model is deep-equal to a
//     byte-capture taken before the zod migration — the model-facing contract
//     did not move.
// (2) TOOLS: a malformed tool call returns "invalid arguments ... nothing was
//     done" and writes NOTHING; stringified numerics still work
//     (z.coerce.number, non-breaking by design).
// (3) STORE READER: row identity is `ts`; a non-ISO ts is skipped as
//     malformed — counted in memory_status, never an addressable row.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatLine } from "../../src/core/logfmt/format.ts";
import { appendLog } from "../../src/core/logfmt/publish.ts";
import { setRepoScope } from "../../src/identity/repokey.ts";
import { addBlock } from "../../src/store/blocklist.ts";
import { appendMemory } from "../../src/store/files/append.ts";
import { loadAll, malformedCount } from "../../src/store/files/load.ts";
import { startViewer, type ViewerServer } from "../../src/viewer/server.ts";
import { loadPlugin } from "../harness.ts";
import { dayFile } from "../helpers/logfmt.ts";
import { removeStore } from "../helpers/remove-store.ts";

// Captured from main (v0.4.1) via loadPlugin() before the zod migration, then
// re-captured for each deliberate move of the model-facing contract — recorded
// here rather than silently, because this test exists precisely so that a wire
// change has to be *said* out loud:
//   * `kw` added to memory_remember and memory_update (write-time
//     retrieval keywords: indexed by the store, never rendered).
//   * Optional consolidation on memory_merge_review retains retrieval aliases.
//   * `session` added to memory_remember: a boolean flag routing the write to
//     the volatile per-session lane; nothing durable, so nothing else moves.
//   * `files` added to memory_remember (POC: file-keyed surfacing — file refs
//     indexed like kw, never rendered; capture auto-populates them from the
//     session's own tool history, so the wire only carries the author's path).
//   * memory_update describes how to split type/scope and quote a requested
//     memory update. Input types and required fields are unchanged.
const KW_WIRE = {
  type: "array",
  items: { type: "string" },
  maxItems: 8,
  description:
    "3-5 keywords for how a FUTURE session would search for this row: aliases and alternate names, verb forms, synonyms of the words you used, the literal command or file name. Indexed for matching only — never shown in an injected block. Skip it when the prose already says it.",
};
const FILES_WIRE = {
  type: "array",
  items: { type: "string" },
  maxItems: 8,
  description:
    "File paths this memory is about (repo-relative when possible). Indexed for file-keyed surfacing: a future session that touches these files surfaces the row even when the wording differs. Indexed for matching only — never shown in an injected block.",
};

const USER_QUOTE_WIRE = {
  type: "string",
  description:
    'Only when the user asked for this: their own words, copied from one message they typed in this session ("remember this" is enough). A match marks the memory user-stated: it needs no code evidence and memory_forget leaves it alone. Omit it for anything you inferred.',
};

const EXPECTED_WIRE = {
  memory_remember: {
    type: "object",
    properties: {
      type: {
        type: "string",
        enum: [
          "decision",
          "learning",
          "preference",
          "blocker",
          "context",
          "pattern",
        ],
        // Deliberate contract move: the trigger-clause rule
        // is stated where the author chooses a type.
        description:
          'Type of memory. A `learning` or `blocker` row must open its content with the observable trigger: "When <symptom>: <fact>" (#419).',
      },
      scope: {
        type: "string",
        description: "Scope/area (e.g., auth, api, ctl)",
      },
      content: { type: "string", description: "The memory content" },
      issue: { type: "string", description: "Related issue" },
      tags: { type: "array", items: { type: "string" } },
      kw: KW_WIRE,
      files: FILES_WIRE,
      status: {
        type: "string",
        enum: ["open", "settled"],
        description:
          "open = live planning thread / frontier (surfaced at session start); settled or omitted = durable knowledge",
      },
      global: {
        type: "boolean",
        description:
          "Store cross-project (visible in every repo): user preferences and general tooling habits. Default false = the memory belongs to THIS repo.",
      },
      session: {
        type: "boolean",
        description:
          "true = a statement true for the CURRENT SESSION only: no durable memory row is created — it is injected into this session's context until compaction or a server restart, and the repository evidence log retains its text. Incompatible with global. Omitted = durable, as always.",
      },
      userQuote: USER_QUOTE_WIRE,
    },
    required: ["type", "scope", "content"],
    additionalProperties: false,
  },
  memory_init: {
    type: "object",
    properties: {
      force: {
        type: "boolean",
        description: "Re-run even if initialized (refresh after drift)",
      },
    },
    required: [],
    additionalProperties: false,
  },
  memory_recall: {
    type: "object",
    properties: {
      scope: { type: "string" },
      type: {
        type: "string",
        enum: [
          "decision",
          "learning",
          "preference",
          "blocker",
          "context",
          "pattern",
        ],
      },
      query: { type: "string" },
      limit: { type: "number" },
    },
    required: [],
    additionalProperties: false,
  },
  memory_update: {
    type: "object",
    properties: {
      scope: {
        type: "string",
        description:
          'Only the part after the first slash in the displayed label. For context/api/retries pass "api/retries", not "context/api/retries".',
      },
      type: {
        type: "string",
        enum: [
          "decision",
          "learning",
          "preference",
          "blocker",
          "context",
          "pattern",
        ],
      },
      content: { type: "string" },
      kw: KW_WIRE,
      query: {
        type: "string",
        description:
          "Row selector: id (ts), clock fragment, or unique content substring. Omit to target the newest active row of scope+type.",
      },
      status: {
        type: "string",
        enum: ["open", "settled"],
        description:
          "Settled or open; omitted keeps the target row's standing (an open frontier row stays open)",
      },
      userQuote: {
        type: "string",
        description:
          "Only when the user asked for or approved this memory update, copy their exact words from one message they typed in this session. Prefer the sentence stating the new fact. A quote under 8 characters must be the whole message. Omit for proposals, hypotheticals and inferences. A match marks the memory user-stated: it needs no code evidence and memory_forget leaves it alone.",
      },
    },
    required: ["scope", "type", "content"],
    additionalProperties: false,
  },
  memory_forget: {
    type: "object",
    properties: {
      scope: { type: "string" },
      type: {
        type: "string",
        enum: [
          "decision",
          "learning",
          "preference",
          "blocker",
          "context",
          "pattern",
        ],
      },
      reason: {
        type: "string",
        description: "Why this is being deleted (audit)",
      },
    },
    required: ["scope", "type", "reason"],
    additionalProperties: false,
  },
  memory_list: {
    type: "object",
    properties: {},
    required: [],
    additionalProperties: false,
  },
  memory_undo: {
    type: "object",
    properties: {
      list: { type: "boolean", description: "List snapshots" },
      snapshot: {
        type: "string",
        description:
          "Store-owned snapshot to restore (bare name from list, or its full path)",
      },
      merge: {
        type: "boolean",
        description:
          "With snapshot: keep rows written after the snapshot instead of refusing",
      },
      force: {
        type: "boolean",
        description:
          "With snapshot: exact rollback even if the file changed since",
      },
    },
    required: [],
    additionalProperties: false,
  },
  memory_evidence: {
    type: "object",
    properties: {
      // `date` is a date, not a path — the pattern is wire-visible on
      // purpose (the host can surface it before a call is ever made).
      date: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
      ev: { type: "string" },
      limit: { type: "number" },
    },
    required: [],
    additionalProperties: false,
  },
  memory_merge_review: {
    type: "object",
    properties: {
      expected: {
        type: "string",
        description:
          "Required with consolidate=true. Copy this step's expected value from the printed consolidation command.",
      },
      consolidate: {
        type: "boolean",
        description:
          "Apply a consolidation proposal, retaining the absorbed row's retrieval aliases on its same-scope survivor",
      },
      loser: {
        type: "string",
        description:
          "Ts id of the stored losing row to supersede (a blocked write was never stored and has no id)",
      },
      survivor: {
        type: "string",
        description: "Ts id of the stored canonical winning row",
      },
      reason: {
        type: "string",
        description:
          "Why the survivor is canonical over the loser (written to evidence)",
      },
    },
    required: ["loser", "survivor", "reason"],
    additionalProperties: false,
  },
  memory_export: {
    type: "object",
    properties: {
      scope: {
        type: "string",
        description: "Only export memories in this exact scope",
      },
      file: {
        type: "string",
        description:
          "Destination inside <memory-root>/exports/ (a relative path resolves against it). Default: <memory-root>/exports/<timestamp>-<unique>.jsonl, unique per export",
      },
    },
    required: [],
    additionalProperties: false,
  },
  memory_import: {
    type: "object",
    properties: {
      file: {
        type: "string",
        description: "Path to a .jsonl export file, inside the memory root",
      },
    },
    required: ["file"],
    additionalProperties: false,
  },
  memory_consolidate: {
    type: "object",
    properties: {
      scope: {
        type: "string",
        description: "Only consider rows in this scope",
      },
      jaccard: {
        type: "number",
        minimum: 0.2,
        maximum: 0.95,
        description: "Similarity floor for 'same statement' (default 0.55)",
      },
      limit: {
        type: "number",
        minimum: 1,
        maximum: 50,
        description: "Maximum proposals to report (default 10)",
      },
    },
    required: [],
    additionalProperties: false,
  },
  memory_decay: {
    type: "object",
    properties: {
      olderThanDays: {
        type: "number",
        default: 14,
        description: "Age threshold in days (default 14)",
      },
      dryRun: {
        type: "boolean",
        default: true,
        description:
          "Preview only (default true). Set false to actually supersede.",
      },
    },
    required: [],
    additionalProperties: false,
  },
  memory_status: {
    type: "object",
    properties: {},
    required: [],
    additionalProperties: false,
  },
};

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "osi-bound-"));
  process.env.OPENCODE_MEMORY_DIR = join(root, "memory");
  setRepoScope(null);
});
afterEach(() => {
  setRepoScope(null);
  delete process.env.OPENCODE_MEMORY_DIR;
  removeStore(root);
});

describe("wire contract — zod generates the exact pre-zod JSON Schema", () => {
  test("all 14 registered tool inputs deep-equal the capture from main", async () => {
    const { tools } = await loadPlugin(root);
    expect(Object.keys(tools).sort()).toEqual(
      Object.keys(EXPECTED_WIRE).sort(),
    );
    for (const [name, expected] of Object.entries(EXPECTED_WIRE)) {
      expect(tools[name]!.input, name).toEqual(expected);
    }
  });
});

describe("tool boundary — malformed calls are clean errors that do nothing", () => {
  test("tags as a string: rejected, nothing written (pre-zod: no shape check — its fate depended on unrelated gate heuristics)", async () => {
    const { tool } = await loadPlugin(root);
    const out = await tool.memory_remember!.execute({
      type: "learning",
      scope: "s",
      content: "a fact that should never land because tags is not an array",
      tags: "not-an-array",
    });
    expect(out).toContain("invalid arguments");
    expect(out).toContain("nothing was done");
    expect(await loadAll()).toHaveLength(0);
  });

  test("kw as a string: rejected, nothing written (the same floor as tags)", async () => {
    const { tool } = await loadPlugin(root);
    const out = await tool.memory_remember!.execute({
      type: "learning",
      scope: "s",
      content: "a fact whose keywords arrived as one string instead of a list",
      kw: "not-an-array",
    });
    expect(out).toContain("invalid arguments");
    expect(out).toContain("nothing was done");
    expect(await loadAll()).toHaveLength(0);

    const tooMany = await tool.memory_remember!.execute({
      type: "learning",
      scope: "s",
      content:
        "a fact with an unbounded keyword list that must not land either",
      kw: Array.from({ length: 9 }, (_, i) => `alias ${i}`),
    });
    expect(tooMany).toContain("invalid arguments");
    expect(await loadAll()).toHaveLength(0);
  });

  test("content as a number: rejected at the boundary (pre-zod: only the gate's content-type floor caught this one field)", async () => {
    const { tool } = await loadPlugin(root);
    const out = await tool.memory_remember!.execute({
      type: "learning",
      scope: "s",
      content: 12345,
    });
    expect(out).toContain("invalid arguments");
    expect(await loadAll()).toHaveLength(0);
  });

  test("type outside the enum is rejected before the gate ever sees it", async () => {
    const { tool } = await loadPlugin(root);
    const out = await tool.memory_remember!.execute({
      type: "nonsense",
      scope: "s",
      content: "content is fine but the type is not one of the six",
    });
    expect(out).toContain("invalid arguments");
    expect(await loadAll()).toHaveLength(0);
  });

  test("dryRun as a STRING is rejected, never coerced to true-or-false and executed", async () => {
    const { tool } = await loadPlugin(root);
    await appendMemory({
      type: "context",
      scope: "s",
      content: "open thread ancient plan about wiring",
      status: "open",
    });
    const out = await tool.memory_decay!.execute({ dryRun: "false" });
    expect(out).toContain("invalid arguments");
    // The row is untouched: a string "false" must not flip the dry-run guard.
    expect((await loadAll())[0]!.superseded_by).toBeUndefined();
  });

  test("coercion is non-breaking: a stringified numeric limit still works", async () => {
    const { tool } = await loadPlugin(root);
    for (const c of [
      "alpha one",
      "beta two",
      "gamma three",
      "delta four",
      "epsilon five",
    ]) {
      await appendMemory({
        type: "learning",
        scope: "s",
        content: `note ${c} about deploys`,
      });
    }
    const out = await tool.memory_recall!.execute({ limit: "2" });
    expect(out).toContain("Found 5 (5 total)");
    expect(out.split("note ").length - 1).toBe(2);
  });
});

describe("viewer boundary — malformed POSTs get 400, not coerced rows", () => {
  let vm: ViewerServer;
  beforeEach(async () => {
    vm = await startViewer(0);
  });
  afterEach(() => vm.server.stop());

  // The viewer CSRF guard refuses text/plain POSTs — and a string body in
  // fetch() defaults to exactly that — so the header is part of the contract.
  const post = (path: string, body: unknown) =>
    fetch(`${vm.url}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  test("restore-entry with missing fields is refused — the empty-row hole (pre-zod: 200 + junk row)", async () => {
    const res = await post("api/restore-entry", { type: "learning" });
    expect(res.status).toBe(400);
    expect(await text(res)).toContain("invalid request");
    expect(await loadAll()).toHaveLength(0);
  });

  test("edit with ts as an object is refused (pre-zod: String() made it '[object Object]')", async () => {
    const res = await post("api/edit", {
      ts: {},
      type: "learning",
      scope: "s",
      content: "c",
      reason: "r",
    });
    expect(res.status).toBe(400);
    expect(await loadAll()).toHaveLength(0);
  });

  test("delete with a non-ISO ts is refused — malformed identity cannot be addressed", async () => {
    const res = await post("api/delete", { ts: "hello", reason: "r" });
    expect(res.status).toBe(400);
  });

  test("well-formed restore-entry still works end to end", async () => {
    const res = await post("api/restore-entry", {
      type: "learning",
      scope: "s",
      content: "a properly shaped restored row",
    });
    expect(res.status).toBe(200);
    expect(await loadAll()).toHaveLength(1);
  });

  const text = (r: Response) => r.text();
});

describe("store reader — ts is validated at load", () => {
  test("a row whose ts is not an ISO instant is skipped and counted, not loaded", async () => {
    await appendLog(
      dayFile(),
      formatLine({
        ts: "hello",
        type: "learning",
        scope: "ops",
        content: "ghost row with junk identity",
      }),
    );
    await appendMemory({
      type: "learning",
      scope: "ops",
      content: "a real row beside the ghost",
    });
    const mems = await loadAll();
    expect(mems).toHaveLength(1);
    expect(mems[0]!.content).toContain("real row");
    expect(malformedCount()).toBe(1);
  });

  test("ISO instants load, including second precision and offsets in ms", async () => {
    await appendLog(
      dayFile(),
      formatLine({
        ts: "2026-01-01T00:00:00Z",
        type: "learning",
        scope: "s",
        content: "second precision ok",
      }),
    );
    await appendLog(
      dayFile(),
      formatLine({
        ts: "2026-01-01T00:00:00.123456Z",
        type: "learning",
        scope: "s",
        content: "fractional precision ok",
      }),
    );
    expect(await loadAll()).toHaveLength(2);
    expect(malformedCount()).toBe(0);
  });

  test("a structurally valid but impossible date is malformed too (Month 13)", async () => {
    await appendLog(
      dayFile(),
      formatLine({
        ts: "2026-13-45T99:99:99.000Z",
        type: "learning",
        scope: "s",
        content: "impossible calendar row",
      }),
    );
    expect(await loadAll()).toHaveLength(0);
    expect(malformedCount()).toBe(1);
  });

  test("status distinguishes skipped rows from absent and explicitly empty content", async () => {
    const { tool, cleanup } = await loadPlugin(root);
    const file = dayFile();
    const ts = "2026-01-01T00:00:00Z";
    const blocked = "2026-01-03T00:00:00Z";
    const empty = 'ts=2026-01-02T00:00:00Z type=learning scope=ops content=""';
    await addBlock(blocked, "fixture");
    const rows = [
      "type=learning scope=ops content=PRIVATE",
      `ts=${ts} scope=ops content=PRIVATE`,
      `ts=${ts} type=learning content=PRIVATE`,
      "ts=PRIVATE type=learning scope=ops content=PRIVATE",
      "   ",
      `ts=${blocked} type=learning scope=ops`,
      `ts=${ts} type=learning scope=ops`,
      empty,
    ];
    await appendLog(file, rows.join("\n"));
    await appendLog(join(root, "memory", "hits.logfmt"), "ev=hit");
    const warnings: string[] = [];
    const warn = console.warn;
    console.warn = (...args) => warnings.push(args.join(" "));
    try {
      expect((await loadAll({ readOnly: true })).map((m) => m.content)).toEqual(
        ["", ""],
      );
      expect(warnings).toHaveLength(0);
      const report = await tool.memory_status!.execute({});
      expect(report).toContain("4 malformed (skipped");
      expect(report).toContain("1 loaded without a content field");
      expect(report).not.toContain("PRIVATE");
      expect(warnings.join("\n")).toContain("malformed row skipped");
      expect(warnings.join("\n")).not.toContain("PRIVATE");
      await Bun.write(file, empty + "\n");
      const clean = await tool.memory_status!.execute({});
      expect(clean).not.toContain("malformed");
      expect(clean).not.toContain("without a content field");
    } finally {
      console.warn = warn;
      await cleanup();
    }
  });

  test("memory_status surfaces the malformed tally; a clean store shows none", async () => {
    const { tool } = await loadPlugin(root);
    const clean = await tool.memory_status!.execute({});
    expect(clean).not.toContain("malformed");
    await appendLog(
      dayFile(),
      formatLine({
        ts: "nope",
        type: "learning",
        scope: "s",
        content: "one bad row",
      }),
    );
    const dirty = await tool.memory_status!.execute({});
    expect(dirty).toContain("1 malformed");
  });
});
