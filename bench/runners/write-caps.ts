// Local diagnostic: bun run bench:write-caps. The gate includes evidence I/O.
// Time only the calls, with three warm-ups and no pass/fail latency threshold.
import { readdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evidenceDir } from "../../src/core/config/paths.ts";
import { parseLine } from "../../src/core/logfmt/format.ts";
import { runWriteGate } from "../../src/gate/gate.ts";
import { extractCallForms, extractPathRefs } from "../../src/gate/resolver.ts";
import { percentile } from "../../src/status/metrics.ts";
import { closeAllLockDatabases } from "../../src/store/lock.ts";

function report(operation: string, chars: number, samples: number[]) {
  console.log(
    JSON.stringify({
      operation,
      chars,
      n: samples.length,
      p50Ms: percentile(samples, 0.5),
      p95Ms: percentile(samples, 0.95),
    }),
  );
}

const root = await mkdtemp(join(tmpdir(), "osi-write-caps-"));
const previous = process.env.OPENCODE_MEMORY_DIR;
process.env.OPENCODE_MEMORY_DIR = root;
try {
  const candidate = {
    type: "learning",
    scope: "caps",
    content: "A".repeat(1_000_000),
  };
  const ctx = {
    liveRoot: join(root, "no-such-tree"),
    evidenceCalls: [],
    hasGateCheck: true,
    trusted: true,
  };
  const probe = "src/main.ts app.run()".padEnd(10_000);
  if (
    extractPathRefs(probe)[0] !== "src/main.ts" ||
    extractCallForms(probe)[0]?.symbol !== "app.run"
  )
    throw new Error("Expected scanners to recognize control");
  const input = probe.padEnd(200_000);
  const suite = process.argv.includes("--samples");
  // Pin the boundary independently. If the cap moves, fail before
  // repeating a potentially expensive scan thousands of times.
  for (const text of [probe.padEnd(10_001), input]) {
    if (extractPathRefs(text).length || extractCallForms(text).length)
      throw new Error("Expected scanners to skip oversized control");
  }
  const chains: string[] = [];
  const gate: number[] = [];
  const scanners: number[] = [];
  for (let i = 0; i < 23; i++) {
    const start = performance.now();
    const out = await runWriteGate(candidate, ctx);
    const elapsed = performance.now() - start;
    if (out.action !== "blocked" || out.reason !== "content_too_long")
      throw new Error("Expected gate to reject oversized content");
    chains.push(out.chain);
    if (i >= 3) gate.push(elapsed);
  }
  // A fast refusal with a missing audit line is a broken fixture. Check
  // the whole batch outside the timer, including writes across midnight.
  const dir = evidenceDir();
  const receipts = readdirSync(dir)
    .sort()
    .filter((file) => file.endsWith(".logfmt"))
    .flatMap((file) => readFileSync(join(dir, file), "utf8").trim().split("\n"))
    .map(parseLine)
    .filter((e) => e?.ev === "write_blocked" && e.reason === "content_too_long")
    .map((e) => e?.chain);
  if (
    receipts.length !== chains.length ||
    chains.some((chain, i) => receipts[i] !== chain)
  )
    throw new Error(
      "Expected a write_blocked receipt for every oversized write",
    );

  // Mixing this allocation-heavy loop with awaited writes destabilizes both.
  for (let i = 0; i < 23; i++) {
    const scanStart = performance.now();
    let matches = 0;
    for (let j = 0; j < (suite ? 300_000 : 1) && !matches; j++)
      matches += extractPathRefs(input).length + extractCallForms(input).length;
    const scanElapsed = performance.now() - scanStart;
    if (matches) throw new Error("Expected scanners to skip oversized content");
    if (i >= 3) scanners.push(scanElapsed);
  }
  if (suite)
    console.log(
      JSON.stringify({ "write-limit": gate, "scanner-limit": scanners }),
    );
  else {
    report("runWriteGate", candidate.content.length, gate);
    report("extractPathRefs + extractCallForms", input.length, scanners);
  }
} finally {
  closeAllLockDatabases();
  if (previous === undefined) delete process.env.OPENCODE_MEMORY_DIR;
  else process.env.OPENCODE_MEMORY_DIR = previous;
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
}
