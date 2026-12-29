// Run locally with bun run bench:redaction. Shared runners can pause either
// batch independently, so elapsed time is not a unit-test assertion.
import { redactSecrets } from "../../src/store/secrets.ts";

function elapsed(text: string, calls: number) {
  const start = performance.now();
  for (let i = 0; i < calls; i++) redactSecrets(text);
  return performance.now() - start;
}

// Give both batches the same number of characters. A linear scan costs about
// the same per batch. Re-reading a run from every "eyJ" in it costs about 16x
// as much on the longer input. The last shape is real tokens, so matches count.
for (const [shape, unit] of [
  ["unmatched PEM", "-----BEGIN PRIVATE KEY-----\n"],
  ["repeated starts", "-eyJaaaaaaaaaaaa"],
  ["short starts", "-eyJ"],
  ["dotted starts", "eyJaaaaaaaa."],
  [
    "whole tokens",
    `eyJ${"a".repeat(20)}.eyJ${"b".repeat(20)}.${"c".repeat(20)} `,
  ],
] as const) {
  const factor = 16;
  const short = unit.repeat(Math.ceil((8 * 1024) / unit.length));
  const long = short.repeat(factor);
  if (
    shape === "unmatched PEM" &&
    (redactSecrets(long) !== long ||
      redactSecrets(`${unit}key\n-----END PRIVATE KEY-----`).includes("key"))
  )
    throw new Error("PEM control failed");
  const calls = 2;
  elapsed(short, calls * factor);
  elapsed(long, calls);
  // Compare the fastest batch at each size to minimize scheduling noise.
  let shortMs = Infinity;
  let longMs = Infinity;
  for (let i = 0; i < 7; i++) {
    shortMs = Math.min(shortMs, elapsed(short, calls * factor));
    longMs = Math.min(longMs, elapsed(long, calls));
  }
  const growth = longMs / shortMs;
  console.log(
    `${shape}: ${short.length} vs ${long.length} characters, ${shortMs.toFixed(3)} vs ${longMs.toFixed(3)} ms per equal-work batch (${growth.toFixed(2)}x)`,
  );
  if (!(growth < 4)) process.exitCode = 1;
}
