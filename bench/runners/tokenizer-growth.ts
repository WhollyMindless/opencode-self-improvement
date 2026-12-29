// Run locally with bun run bench:tokenizer. Shared runners can pause either
// batch independently, so elapsed time is not a unit-test assertion.
import { numericTokens } from "../../src/core/tokenize.ts";
import { words } from "../../src/recall/score.ts";

function elapsed(scan: typeof words, text: string, calls: number) {
  const start = performance.now();
  for (let i = 0; i < calls; i++) scan(text);
  return performance.now() - start;
}

// Give both batches the same number of characters. A linear scan costs
// about the same per batch. Quadratic rescanning costs about 40x as
// much on the longer inputs, as the old acronym regex did on capitals.
for (const [shape, short] of [
  ["digit-free identifier", "x".repeat(400)],
  ["capitals", "A".repeat(400)],
  ["hyphens", "a-a-a-".repeat(100)],
  ["lowercase", "a".repeat(400)],
] as const) {
  const factor = 40;
  const long = short.repeat(factor);
  const scan = shape === "digit-free identifier" ? numericTokens : words;
  if (
    scan === numericTokens &&
    (scan(long).length || scan(`${long} 1,024`).join() !== "1024")
  )
    throw new Error("Numeric token control failed");
  const calls = 2;
  elapsed(scan, short, calls * factor);
  elapsed(scan, long, calls);
  // Compare the fastest batch at each size to minimize scheduling noise.
  let shortMs = Infinity;
  let longMs = Infinity;
  for (let i = 0; i < 7; i++) {
    shortMs = Math.min(shortMs, elapsed(scan, short, calls * factor));
    longMs = Math.min(longMs, elapsed(scan, long, calls));
  }
  const growth = longMs / shortMs;
  console.log(
    `${shape}: ${short.length} vs ${long.length} characters, ${shortMs.toFixed(3)} vs ${longMs.toFixed(3)} ms per equal-work batch (${growth.toFixed(2)}x)`,
  );
  if (!(growth < 4)) process.exitCode = 1;
}
