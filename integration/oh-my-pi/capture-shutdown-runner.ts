import assert from "node:assert/strict";
import { join } from "node:path";
import { openSession } from "./session.ts";
import { readFileSync, readdirSync } from "node:fs";
import { parseLine } from "../../src/core/logfmt/format.ts";
import { awaitCapture } from "../support/await-capture.ts";
import { testSetSessionShutdownHandlerTimeoutMs } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { loadAll } from "../../src/store/files/load.ts";

const [cwd, agentDir, baseUrl, extensionPath, scenario] = process.argv.slice(2);
const cancelled = Promise.withResolvers<void>();
let modelCalls = 0;
const entered = Promise.withResolvers<void>();
const release = Promise.withResolvers<void>();
const proxy = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const body = await req.text();
    if (body.includes("You mine one coding-agent session transcript")) {
      modelCalls++;
      req.signal.addEventListener("abort", () => cancelled.resolve(), {
        once: true,
      });
      entered.resolve();
      if (scenario === "unanswered" || scenario === "request-timeout")
        await release.promise;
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
if (scenario === "false-grant") {
  testSetSessionShutdownHandlerTimeoutMs(50);
  try {
    await assert.rejects(
      openSession(cwd, agentDir, `http://127.0.0.1:${proxy.port}/v1`, {
        extensionPath,
      }),
      /does not honor its exported shutdown grant/,
    );
    console.log(`CAPTURE-SHUTDOWN-PASS ${scenario}`);
  } finally {
    proxy.stop(true);
  }
  process.exit(0);
}
if (scenario === "request-timeout")
  await Bun.write(
    join(process.env.OPENCODE_MEMORY_DIR!, "oh-my-pi.json"),
    JSON.stringify({ captureRequestTimeoutMs: 500 }),
  );
const { session } = await openSession(
  cwd,
  agentDir,
  `http://127.0.0.1:${proxy.port}/v1`,
  { extensionPath, mode: scenario === "short-grant" ? "print" : "rpc" },
);
try {
  await session.prompt(
    `SHUTDOWN::turn We finished the archive change. Remember that ${fact} The batch importer respects the staging rate limit per key, which matters while wiring the importer tooling.`,
  );
  if (scenario !== "short-grant") await entered.promise;
  if (scenario === "answered" || scenario === "request-timeout")
    await awaitCapture(process.env.OPENCODE_MEMORY_DIR!);
  await session.dispose();
  if (scenario === "unanswered" || scenario === "request-timeout") {
    await Promise.race([
      cancelled.promise,
      Bun.sleep(5000).then(() => {
        throw new Error("Provider transport did not receive cancellation");
      }),
    ]);
  }
  release.resolve();
  const rows = await loadAll();
  assert.deepEqual(
    rows.map((row) => row.content),
    scenario === "answered" ? [fact] : [],
  );
  const evidenceDir = join(process.env.OPENCODE_MEMORY_DIR!, "evidence");
  const evidence = readdirSync(evidenceDir).flatMap((file) =>
    readFileSync(join(evidenceDir, file), "utf8").split("\n").map(parseLine),
  );
  const reason =
    scenario === "answered"
      ? "completed"
      : scenario === "unanswered"
        ? "host_shutdown"
        : scenario === "request-timeout"
          ? "request_timeout"
          : "insufficient_host_grant";
  assert.ok(
    evidence.some((row) => row?.reason === reason),
    `Missing terminal evidence: ${reason}`,
  );
  assert.equal(modelCalls, scenario === "short-grant" ? 0 : 1);
  if (rows.length) assert.ok(rows[0].tags?.includes("auto-capture"));
  console.log(`CAPTURE-SHUTDOWN-PASS ${scenario}`);
} finally {
  release.resolve();
  await session.dispose();
  proxy.stop(true);
}
