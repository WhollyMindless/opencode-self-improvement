import assert from "node:assert/strict";
import { tsImport } from "tsx/esm/api";

assert.equal(process.release.name, "node");
assert.equal("Bun" in globalThis, false);
await tsImport("./consumer.ts", import.meta.url);
