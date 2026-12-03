import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";

test("native Cordis: gated tools, global/project sharing, context and disposal", () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-memory-"));
  try {
    // The engine caches SQLite lock handles for process lifetime. A child also
    // proves environment/store isolation and lets Windows remove files on exit.
    execFileSync(
      process.execPath,
      [
        "--import",
        "tsx",
        fileURLToPath(new URL("./fixtures/native.ts", import.meta.url)),
      ],
      {
        env: {
          ...process.env,
          DSH_ADAPTER_TEST_ROOT: root,
          OPENCODE_MEMORY_DIR: join(root, "memory"),
        },
        timeout: 60_000,
        stdio: "pipe",
      },
    );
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
