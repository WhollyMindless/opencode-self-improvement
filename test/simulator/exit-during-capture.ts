import assert from "node:assert/strict";
import { join } from "node:path";
import { TestHost } from "./host.ts";

const directory = process.argv[2];
assert.ok(directory);
assert.equal(process.env.OPENCODE_MEMORY_DIR, join(directory, "memory"));
const host = new TestHost("interrupted", {
  directory,
  options: { autoCapture: true },
});
await host.start();
await host.ground("writer");
const saved = await host.invoke("writer", "memory_remember", {
  type: "learning",
  scope: "archive",
  content: "The nightly archive job keeps fourteen days of tarballs.",
  status: "settled",
});
assert.match(saved.content, /^Remembered:/);

host.transcripts.set("writer", [
  {
    role: "user",
    text: "Remember that staging deployments require a signed manifest from the build agent. We finished the importer changes and verified the deployment workflow against the staging environment before rolling it out.",
  },
]);
const pending = host.generation.pause("exit inside generation");
void host.turnEnd("writer");
await pending.entered;
// Exit without resolving generation or invoking the runtime's cooperative cleanup.
process.exit(42);
