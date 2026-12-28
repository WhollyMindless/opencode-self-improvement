import { expect, spyOn, test } from "bun:test";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { formatLine } from "../../src/core/logfmt/format.ts";
import { runWriteGate, type WriteCandidate } from "../../src/gate/gate.ts";
import { rememberSessionDir } from "../../src/identity/repokey.ts";
import * as rows from "../../src/store/files/supersede.ts";
import { MAX_CONTENT_CHARS } from "../../src/store/model/memory.ts";
import * as evidence from "../../src/telemetry/record.ts";
import { readEvidenceLog } from "../helpers/logfmt.ts";
import { withTempStore } from "../helpers/temp-store.ts";

const store = withTempStore();
const scope = "backend";
const sid = "gate-records";
const first = "2026-01-01T00:00:00.000Z";
const second = "2026-01-02T00:00:00.000Z";
const skipped = "2026-01-03T00:00:00.000Z";
const routing = "use Fastify for API routing";

function seed(ts: string, type: string, content: string) {
  mkdirSync(store.memoryDir, { recursive: true });
  appendFileSync(
    join(store.memoryDir, ts.slice(0, 10) + ".logfmt"),
    formatLine({ ts, type, scope, content }) + "\n",
  );
}

function context() {
  rememberSessionDir(sid, store.root);
  return {
    sessionID: sid,
    liveRoot: store.root,
    evidenceCalls: [],
    hasGateCheck: true,
    durable: [] as string[],
  };
}

const size = MAX_CONTENT_CHARS + 1;
const refusals: [string, Partial<WriteCandidate>, string, string][] = [
  [
    "invalid_content",
    { content: 1 as unknown as string },
    "content_type=number",
    "must be a string",
  ],
  [
    "content_too_long",
    { content: "a".repeat(size) },
    `len=${size},max=${MAX_CONTENT_CHARS}`,
    "Distill",
  ],
  ["invalid_metadata", { kw: ["a\nb"] }, "fields=kw", "control characters"],
  [
    "credential_in_metadata",
    { kw: ["ghp_" + "a".repeat(36)] },
    "field=kw",
    "Credential-shaped",
  ],
  ["symptom_missing", { type: "learning" }, "type=learning", "When <symptom>"],
  [
    "auto_capture_order",
    { tags: ["auto-capture"], content: "Do not extend this to dict inputs." },
    "type=context,pattern=imperative",
    "what was observed",
  ],
  [
    "superseded_overlap",
    { type: "decision", content: routing },
    `supersedes_check_${first},score=0.67,review_gated`,
    "memory_update",
  ],
  ["session_scoped_global", { session: true, repo: "global" }, "", "Drop one"],
  ["session_lane_unavailable", { session: true }, "", "live session"],
];

for (const [reason, patch, flags, hint] of refusals) {
  test(`write refusal: ${reason}`, async () => {
    if (reason === "superseded_overlap")
      seed(first, "decision", "use Express for API routing");
    const { OPENCODE_MEMORY_SYMPTOM: symptom, OPENCODE_MEMORY_ORDER: order } =
      process.env;
    process.env.OPENCODE_MEMORY_SYMPTOM = "on";
    process.env.OPENCODE_MEMORY_ORDER = "on";
    try {
      const out = await runWriteGate(
        {
          type: "context",
          scope,
          content: "The backend serves HTTP.",
          ...patch,
        },
        context(),
      );
      const lines = readEvidenceLog();
      const chain = out.chain;
      expect(chain).toBeTruthy();
      const start = ["gate_start", "graph_current", "ref_stale_scan"];
      const events =
        reason === "superseded_overlap"
          ? [...start, "dedup_overlap", "write_blocked", "merge_proposal"]
          : patch.session
            ? [...start, "dedup_clean", "write_blocked"]
            : ["write_blocked"];
      expect(lines.map((l) => l.ev)).toEqual(events);
      expect(lines.find((l) => l.ev === "write_blocked")).toMatchObject({
        sid,
        chain,
        gate: "4",
        reason,
        flags: `[${flags}]`,
      });
      if (reason === "superseded_overlap")
        expect(lines.at(-1)).toMatchObject({
          chain,
          candidate: first,
          incoming: chain,
          canonical: first,
          source: "durable_decision",
          review: "advisory",
          incoming_stored: "false",
        });
      expect(out.action).toBe("blocked");
      expect(out.reason).toBe(reason);
      expect(out.hint).toContain(hint);
    } finally {
      if (symptom === undefined) delete process.env.OPENCODE_MEMORY_SYMPTOM;
      else process.env.OPENCODE_MEMORY_SYMPTOM = symptom;
      if (order === undefined) delete process.env.OPENCODE_MEMORY_ORDER;
      else process.env.OPENCODE_MEMORY_ORDER = order;
    }
  });
}

function seedSignature() {
  writeFileSync(
    join(store.root, "table_manager.ts"),
    "export function save(config, opts) { return [config, opts]; }\n",
  );
}

function seedRegistry() {
  writeFileSync(
    join(store.memoryDir, "canonical.logfmt"),
    formatLine({
      ts: "REG-1",
      type: "canonical",
      entity: "API routing",
      value: "Fastify",
      scope,
      source: "AGENTS.md:42",
      review: "approved",
    }) + "\n",
  );
}

test("a later canonical batch keeps the last drift pointer", async () => {
  seedSignature();
  seed(first, "pattern", "use table_manager.save(opts) for Fastify");
  seed(second, "pattern", "use table_manager.save(opts) for Fastify");
  const rival = "2026-01-04T00:00:00.000Z";
  seed(rival, "decision", "Express for API routing");
  seedRegistry();
  const out = await runWriteGate(
    { type: "decision", scope, content: routing },
    context(),
  );
  expect(out.action).toBe("promoted");
  const lines = readEvidenceLog();
  expect(
    lines.filter((l) => l.ev === "superseded_by").map((l) => [l.reason, l.mem]),
  ).toEqual([
    ["drift", first],
    ["drift", second],
    ["canonical", rival],
  ]);
  expect(lines.at(-1)).toMatchObject({
    ev: "write_promoted",
    chain: out.chain,
    supersedes: second,
  });
});

for (const reason of ["drift", "canonical", "numeric_conflict"] as const) {
  test(`retirements: ${reason}`, async () => {
    const vat = (n: number) =>
      `This site's fallback VAT rate is ${n} basis points (VAT_BPS).`;
    const candidate: WriteCandidate = {
      scope,
      type: "context",
      content: vat(1900),
    };
    if (reason === "drift") {
      seedSignature();
      for (const ts of [first, second, skipped])
        seed(ts, "pattern", "use table_manager.save(opts)");
      candidate.type = "pattern";
      candidate.content = "use table_manager.save(config, opts)";
    } else if (reason === "canonical") {
      seed(first, "decision", "Express for API routing");
      seed(second, "decision", "Hapi for API routing");
      seed(skipped, "decision", "Koa for API routing");
      seedRegistry();
      candidate.type = "decision";
      candidate.content = routing;
    } else {
      seed(first, "context", vat(2150));
      seed(second, "context", vat(2200));
      seed(skipped, "context", vat(2300));
    }
    const ctx = context();
    const ledgers: string[][] = [];
    const record = evidence.record;
    const batch = rows.markManySupersededReport;
    const audit = spyOn(evidence, "record").mockImplementation(
      (event, ...args) => {
        if (event === "superseded_by") ledgers.push([...ctx.durable]);
        return record(event, ...args);
      },
    );
    // Another writer wins the last row between the scan and the real batch.
    const publish = spyOn(rows, "markManySupersededReport").mockImplementation(
      async (plan, ledger) => {
        expect(plan.map((entry) => entry.ts)).toEqual([first, second, skipped]);
        await batch([
          { ts: skipped, fields: { superseded_by: "other", reason: "drift" } },
        ]);
        return batch(plan, ledger);
      },
    );
    try {
      const out = await runWriteGate(candidate, ctx);
      const lines = readEvidenceLog();
      const chain = out.chain;
      expect(chain).toBeTruthy();
      const order = {
        drift: [
          "graph_drift",
          "ref_stale_scan",
          "ref_stale",
          "ref_stale",
          "ref_stale",
          "superseded_by",
          "superseded_by",
          "dedup_clean",
        ],
        canonical: [
          "graph_current",
          "ref_stale_scan",
          "canonical_hit",
          "superseded_by",
          "superseded_by",
          "dedup_clean",
        ],
        numeric_conflict: [
          "graph_current",
          "ref_stale_scan",
          "dedup_clean",
          "superseded_by",
          "superseded_by",
        ],
      };
      expect(lines.map((l) => l.ev)).toEqual([
        "gate_start",
        ...order[reason],
        "write_promoted",
      ]);
      expect(ledgers).toEqual([
        [first, second],
        [first, second],
      ]);
      const retired = lines.filter((l) => l.ev === "superseded_by");
      for (const [i, mem] of [first, second].entries()) {
        const detail = {
          drift: {
            symbol: "table_manager.save",
            from: "save(opts)",
            to: "save(config, opts)",
          },
          canonical: {
            entity: "API routing",
            from: ["Express", "Hapi"][i],
            to: "Fastify",
          },
          numeric_conflict: {
            symbol: "VAT",
            from: ["2150", "2200"][i],
            to: "1900",
          },
        };
        expect(retired[i]).toMatchObject({
          sid,
          chain,
          gate: "2",
          mem,
          reason,
          target: reason === "numeric_conflict" ? out.ts : chain,
          ...detail[reason],
        });
      }
      expect(lines.at(-1)).toMatchObject({
        chain,
        mem: out.ts,
        supersedes: reason === "drift" ? second : first,
      });
      expect(out.action).toBe("promoted");
    } finally {
      publish.mockRestore();
      audit.mockRestore();
    }
  });
}
