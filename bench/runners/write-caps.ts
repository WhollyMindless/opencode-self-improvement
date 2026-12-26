// Local diagnostic: bun run bench:write-caps. The gate includes evidence I/O.
// Time only the calls, with one warm-up and no pass/fail latency threshold.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  const input = "A".repeat(200_000);
  const gate: number[] = [];
  const scanners: number[] = [];
  for (let i = 0; i < 21; i++) {
    const start = performance.now();
    const out = await runWriteGate(candidate, ctx);
    const elapsed = performance.now() - start;
    if (out.action !== "blocked" || out.reason !== "content_too_long")
      throw new Error("Expected gate to reject oversized content");
    if (i > 0) gate.push(elapsed);

    const scanStart = performance.now();
    const paths = extractPathRefs(input);
    const calls = extractCallForms(input);
    const scanElapsed = performance.now() - scanStart;
    if (paths.length || calls.length)
      throw new Error("Expected scanners to skip oversized content");
    if (i > 0) scanners.push(scanElapsed);
  }
  report("runWriteGate", candidate.content.length, gate);
  report("extractPathRefs + extractCallForms", input.length, scanners);
} finally {
  closeAllLockDatabases();
  if (previous === undefined) delete process.env.OPENCODE_MEMORY_DIR;
  else process.env.OPENCODE_MEMORY_DIR = previous;
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
}
