import assert from "node:assert/strict";
import {
  assertAdapterApiVersion,
  setupMemory,
} from "opencode-self-improvement/host";
import { assertAdapterApiVersion as checkStatus } from "opencode-self-improvement/status";

assert.equal(process.release.name, "node");
assert.equal("Bun" in globalThis, false);
for (const entry of ["host", "status"]) {
  const url = import.meta.resolve(`opencode-self-improvement/${entry}`);
  assert(url.endsWith(`/dist/${entry}/index.js`), url);
}
assert.equal(assertAdapterApiVersion, checkStatus);
if (process.argv[2] === "reject") {
  await assert.rejects(
    setupMemory({ apiVersion: "0.1.0" }),
    /Adapter API mismatch: adapter requires "0\.1\.0"; engine provides 0\.2\.0/,
  );
} else {
  await import("./consumer.ts");
}
