import assert from "node:assert/strict";
import { join } from "node:path";
import { readFileSync, readdirSync } from "node:fs";
import { parseLine } from "../../src/core/logfmt/format.ts";
import { openSession } from "./session.ts";
import { loadAll } from "../../src/store/files/load.ts";

const [cwd, agentDir, baseUrl, extensionPath, scenario] = process.argv.slice(2);
const entered = Promise.withResolvers<void>();
const cancelled = Promise.withResolvers<void>();
const release = Promise.withResolvers<void>();
const proxy = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const body = await req.text();
    if (body.includes("You mine one coding-agent session transcript")) {
      req.signal.addEventListener("abort", () => cancelled.resolve(), {
        once: true,
      });
      entered.resolve();
      if (scenario === "unanswered") await release.promise;
      else await Bun.sleep(3400);
    }
    return fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
  },
});
const fact = "The nightly archive job keeps fourteen days of tarballs.";
await Bun.write(join(cwd, "archive.txt"), fact);
if (scenario === "unanswered")
  await Bun.write(
    join(process.env.OPENCODE_MEMORY_DIR!, "pi.json"),
    JSON.stringify({ captureRequestTimeoutMs: 1000 }),
  );
const { session, runtime } = await openSession(
  cwd,
  agentDir,
  `http://127.0.0.1:${proxy.port}/v1`,
  { extensionPath },
);
try {
  await session.prompt(
    `SHUTDOWN::turn We finished the archive change. Remember that ${fact} The batch importer respects the staging rate limit per key, which matters while wiring the importer tooling.`,
  );
  await entered.promise;
  await runtime.dispose();
  if (scenario === "unanswered") {
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        cancelled.promise,
        new Promise<never>((_, reject) => {
          watchdog = setTimeout(
            () => reject(new Error("Provider did not observe abort")),
            5000,
          );
        }),
      ]);
    } finally {
      clearTimeout(watchdog);
    }
  }
  release.resolve();
  const rows = await loadAll();
  assert.deepEqual(
    rows.map((row) => row.content),
    scenario === "unanswered" ? [] : [fact],
  );
  if (rows.length) assert.ok(rows[0].tags?.includes("auto-capture"));
  const evidenceDir = join(process.env.OPENCODE_MEMORY_DIR!, "evidence");
  const evidence = readdirSync(evidenceDir).flatMap((file) =>
    readFileSync(join(evidenceDir, file), "utf8").split("\n").map(parseLine),
  );
  assert.ok(
    evidence.some(
      (row) =>
        row?.ev === "auto_capture_finish" &&
        row.harness === "pi" &&
        row.reason ===
          (scenario === "unanswered" ? "request_timeout" : "completed"),
    ),
    "Missing capture completion receipt before disposal returned",
  );
  console.log(`CAPTURE-SHUTDOWN-PASS ${scenario}`);
} finally {
  release.resolve();
  await runtime.dispose();
  proxy.stop(true);
}
