// Write-latency bench: runWriteGate cost vs the number of embedded call forms.
// The shipped resolver shares ONE tree index per write; the "old" column
// re-implements the pre-fix path (a full 8-glob tree scan + serial reads per
// call form, in gate1 AND per scope memory in gate2) so before/after is
// reproducible on any machine. Hermetic: synthetic repo fixture + temp store.
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  mkdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseLine } from "../../src/core/logfmt/format.ts";
import { runWriteGate } from "../../src/gate/gate.ts";
import { appendMemory } from "../../src/store/files/append.ts";
import { closeAllLockDatabases } from "../../src/store/lock.ts";
import { evidenceDir } from "../../src/core/config/paths.ts";

// ---- old model (pre-fix): full enumeration per call form -------------------
const SKIP_DIRS = ["node_modules", ".git", ".hg", ".svn"];
const SOURCE_EXTS = ["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs"];
function relRank(rel: string): number {
  const seg = rel.split("/");
  if (seg.some((s) => SKIP_DIRS.includes(s))) return Infinity;
  if (rel.endsWith(".d.ts")) return Infinity;
  let rank = 0;
  if (seg.includes("src")) rank -= 100;
  if (seg.some((s) => ["dist", "build", "out", "lib"].includes(s))) rank += 50;
  if (/\.(js|mjs|cjs)$/.test(rel)) rank += 10;
  return rank;
}
async function oldScan(liveRoot: string): Promise<string[]> {
  const out = new Set<string>();
  for (const ext of SOURCE_EXTS) {
    try {
      for await (const f of new Bun.Glob(`**/*.${ext}`).scan(liveRoot))
        out.add(f);
    } catch {}
  }
  return [...out].filter((f) => relRank(f) < Infinity);
}
async function oldFindLiveCall(
  name: string,
  liveRoot: string,
): Promise<string | null> {
  const files = (await oldScan(liveRoot)).sort();
  for (const rel of files) {
    let text: string;
    try {
      text = await Bun.file(join(liveRoot, rel)).text();
    } catch {
      continue;
    }
    if (text.includes(name)) return rel;
  }
  return null;
}

function timed(label: string, ms: number) {
  console.log(`${label.padEnd(42)} ${ms.toFixed(0)}ms`);
}

const previous = process.env.OPENCODE_MEMORY_DIR;
const root = mkdtempSync(join(tmpdir(), "osi-wbench-"));
const repo = join(root, "repo");
const SCOPE = "wbench";
const ctx = { liveRoot: repo, evidenceCalls: [], hasGateCheck: true };

async function measure(
  k: number,
  sample: number | string,
  control?: { wrong: number } | { stale: true },
) {
  const wrong = control && "wrong" in control ? control.wrong : undefined;
  const stale = control && "stale" in control;
  process.env.OPENCODE_MEMORY_DIR = join(root, `memory-${k}-${sample}`);
  // Scope memories with embedded call forms: gate2 resolves every one of them.
  for (let i = 0; i < 20; i++) {
    const content =
      i % 4 === 0
        ? `Seeded note ${i}: widgets.widget${i}(a, b, c${stale && i === 16 ? ", d" : ""}) returns the sum in src/mod${i % 20}/file${i}.ts`
        : `Seeded note ${i}: plain prose without call forms`;
    await appendMemory({ type: "learning", scope: SCOPE, content });
  }

  const symbols = Array.from({ length: k }, (_, i) => `widgets.widget${i}`);
  const forms = symbols
    .map((s, i) => `${s}(a, b, c${i === wrong ? ", d" : ""})`)
    .join(" and ");
  const candidate = {
    type: "learning",
    scope: SCOPE,
    content: `When the widget sum is wrong: ${forms} verified in src/mod0/file0.ts.`,
  };
  const start = performance.now();
  const result = await runWriteGate(candidate, ctx);
  const elapsed = performance.now() - start;
  if (wrong !== undefined) {
    if (
      result.action !== "blocked" ||
      result.reason !== "drift_ref_stale_incoming"
    )
      throw new Error(
        `Live lookup failed for widget${wrong}: ${JSON.stringify(result)}`,
      );
    return elapsed;
  }
  if (result.action !== "promoted" || result.evidenceError)
    throw new Error(JSON.stringify(result));
  // Each sample owns a fresh directory. A write can span two daily logs.
  const dir = evidenceDir();
  const events = readdirSync(dir)
    .filter((file) => file.endsWith(".logfmt"))
    .flatMap((file) => readFileSync(join(dir, file), "utf8").trim().split("\n"))
    .map(parseLine)
    .filter((e) => e?.chain === result.chain);
  if (
    !events.some((e) => e?.ev === "write_promoted" && e.mem === result.ts) ||
    !events.some(
      (e) => e?.ev === "graph_current" && e.resolved === symbols.join(","),
    ) ||
    !events.some(
      (e) =>
        e?.ev === "ref_stale_scan" &&
        String(e.scanned) === "20" &&
        String(e.found) === (stale ? "1" : "0"),
    )
  )
    throw new Error(
      "Expected candidate references and a 20-row scan: " +
        JSON.stringify(events),
    );
  return elapsed;
}

try {
  const SRC_N = 300;
  const NM_N = 5000;

  for (let i = 0; i < SRC_N; i++) {
    const dir = join(repo, "src", `mod${i % 20}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, `file${i}.ts`),
      `export function widget${i}(a, b, c) { return a + b + c; }\nexport const helper${i} = ${i};\n`,
    );
  }
  const nm = join(repo, "node_modules", "pkg", "lib");
  mkdirSync(nm, { recursive: true });
  for (let i = 0; i < NM_N; i++)
    writeFileSync(join(nm, `d${i}.ts`), `export function decoy${i}() {}\n`);

  // A graph_current receipt lists attempted lookups even on a miss. Prove
  // that the live definitions are reachable with a wrong-arity control.
  for (let i = 0; i < 5; i++) await measure(5, `incoming-${i}`, { wrong: i });
  // A scan receipt counts inputs even when no live reference was found.
  await measure(5, "stored", { stale: true });
  if (process.argv.includes("--samples")) {
    const samples = [];
    for (let i = 0; i < 23; i++) {
      const ms = await measure(5, i);
      if (i >= 3) samples.push(ms);
    }
    console.log(JSON.stringify({ write: samples }));
  } else {
    const scopeForms = 5;
    for (const k of [1, 3, 5]) {
      timed(`shipped — ${k} call form(s)`, await measure(k, 0));
      const t1 = performance.now();
      for (let i = 0; i < k + scopeForms; i++)
        await oldFindLiveCall(`widget${i % SRC_N}`, repo);
      timed(
        `old model — ${k + scopeForms} scans + reads`,
        performance.now() - t1,
      );
    }
  }
} finally {
  closeAllLockDatabases();
  if (previous === undefined) delete process.env.OPENCODE_MEMORY_DIR;
  else process.env.OPENCODE_MEMORY_DIR = previous;
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}
