import assert from "node:assert/strict";
import { assertAdapterApiVersion } from "opencode-self-improvement/host";
import { assertAdapterApiVersion as checkStatus } from "opencode-self-improvement/status";

assert.equal(process.release.name, "node");
assert.equal("Bun" in globalThis, false);
for (const entry of ["host", "status"]) {
  const url = import.meta.resolve(`opencode-self-improvement/${entry}`);
  assert(url.endsWith(`/dist/${entry}/index.js`), url);
}
assert.equal(assertAdapterApiVersion, checkStatus);
await import("./consumer.ts");
