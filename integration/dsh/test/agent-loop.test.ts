import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

test("real agent loop: delivery, disposal and cross-process public-API store sharing", () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-loop-"));
  try {
    const run = (fixture: string, extra = {}) =>
      execFileSync(
        process.execPath,
        [
          "--import",
          "tsx",
          fileURLToPath(new URL(`./fixtures/${fixture}.ts`, import.meta.url)),
        ],
        {
          env: {
            ...process.env,
            DSH_ADAPTER_TEST_ROOT: root,
            OPENCODE_MEMORY_DIR: join(root, "memory"),
            ...extra,
          },
          timeout: 60_000,
          stdio: "pipe",
        },
      );
    run("agent-loop");
    run("reference-consumer");
    run("agent-loop", { DSH_REFERENCE_READBACK: "1" });
  } finally {
    assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep));
    rmSync(root, {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 200,
    });
  }
});
