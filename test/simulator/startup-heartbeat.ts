import assert from "node:assert/strict";
import { join } from "node:path";
import { TestHost } from "./host.ts";

const [, , directory, mode] = process.argv;
assert.ok(directory);
assert.equal(process.env.OPENCODE_MEMORY_DIR, join(directory, "memory"));
assert.equal(process.env.OPENCODE_COMMANDS_DIR, join(directory, "commands"));
assert.ok(mode === "on" || mode === "off");

const host = new TestHost("startup", {
  directory,
  options: { autoCapture: mode === "on" },
});
try {
  await host.start();
} finally {
  await host.close();
}
