import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import type { Context } from "@deepseek-ai/cordis";
const { apply, EXPECTED_API_VERSION } = await import(
  process.env.DSH_ADAPTER_MODULE ?? "opencode-self-improvement/dsh"
);

// Only run as an installed consumer in a fresh process: no loader hooks, aliases,
// mock engine, or shared import cache can hide which artifact was exercised.
assert.equal(EXPECTED_API_VERSION, "0.1.0");
const store = process.env.OPENCODE_MEMORY_DIR!;
assert.ok(store);
assert.equal(existsSync(store), false);
let hostReads = 0;
let configReads = 0;
const ctx = new Proxy({} as Context, {
  get() {
    hostReads++;
    throw new Error("Host accessed before version rejection");
  },
});
for (const autoCapture of [true, false]) {
  const config = new Proxy(
    { options: { autoCapture } },
    {
      get(target, key, receiver) {
        configReads++;
        return Reflect.get(target, key, receiver);
      },
    },
  );
  await assert.rejects(apply(ctx, config), (error: unknown) => {
    assert.ok(error instanceof Error);
    if (process.env.DSH_VERSION_REJECTION === "missing-export") {
      assert.match(
        error.message,
        /Cannot load opencode-self-improvement\/host/,
      );
      assert.match(error.message, /requires adapter API 0\.1\.0/);
      assert.match(
        error.message,
        /Install the exact engine artifact pinned in the adapter README/,
      );
      assert.equal(error.cause, undefined, "do not attach raw loader errors");
    } else {
      const version = process.env.DSH_REJECTED_API;
      assert.ok(["0.0.9", "0.1.1", "0.2.0"].includes(version!));
      assert.ok(
        error.message.includes(
          `Adapter API mismatch: adapter requires "0.1.0"; engine provides ${version}`,
        ),
        error.message,
      );
      assert.match(
        error.message,
        /Install the engine release tested by this adapter/,
      );
    }
    return true;
  });
  assert.equal(
    hostReads,
    0,
    "no tool, lifecycle or provider services before rejection",
  );
  assert.equal(
    configReads,
    0,
    "no capture configuration or lifetime setup before rejection",
  );
  assert.equal(
    existsSync(store),
    false,
    "no memory or evidence store before rejection",
  );
}
