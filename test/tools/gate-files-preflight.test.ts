// File-keyed surfacing (issue #763): explicit `files` are validated at the
// same preflight as every other metadata field — BEFORE GATE-2 drift
// supersession — so a correction with an unsafe path can never retire the row
// it corrects and then fail at the store's choke point, leaving zero active
// copies. Unsafe AUTOMATIC paths are omitted at capture time instead (pinned
// in test/capture/touched-files.test.ts); the secret guard at appendMemory
// stays the last line of defence, not the first.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendMemory } from "../../src/store/files/append.ts";
import { loadAll } from "../../src/store/files/load.ts";
import { isActive } from "../../src/store/model/predicates.ts";
import { runWriteGate } from "../../src/gate/gate.ts";
import { setRepoScope } from "../../src/identity/repokey.ts";
import { removeStore } from "../helpers/remove-store.ts";

// The reviewer's filename: `sk-` followed by 16+ chars of [A-Za-z0-9_-] is a
// credential prefix family, so the secret guard catches a path shaped like it.
const CREDENTIAL_PATH = "src/sk-loading-placeholder-card.tsx";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "osi-files-preflight-"));
  process.env.OPENCODE_MEMORY_DIR = join(root, "memory");
  setRepoScope(null);
});
afterEach(() => {
  setRepoScope(null);
  delete process.env.OPENCODE_MEMORY_DIR;
  removeStore(root);
});

const write = (content: string, extra: Record<string, unknown> = {}) =>
  runWriteGate(
    { type: "context", scope: "site-config", content, ...extra },
    { liveRoot: root, evidenceCalls: [], hasGateCheck: true, trusted: true },
  );

describe("files preflight — a refused correction never retires its target", () => {
  test("a credential-shaped explicit path is blocked before drift supersession", async () => {
    const first = await write(
      "This site's fallback VAT rate is 2150 basis points (VAT_BPS).",
    );
    expect(first.action).toBe("promoted");
    const firstTs = first.action === "promoted" ? first.ts : "";

    // The correction carries the credential-shaped path AND conflicts with
    // the stored row's symbol value: drift supersession WOULD retire the
    // first row if the gate let the write proceed to the store.
    let threw: unknown;
    let outcome: Awaited<ReturnType<typeof write>> | undefined;
    try {
      outcome = await write(
        "This site's fallback VAT rate is 1900 basis points (VAT_BPS).",
        { files: [CREDENTIAL_PATH] },
      );
    } catch (err) {
      threw = err;
    }

    // No correction can leave a row with zero active copies.
    const active = (await loadAll()).filter(isActive);
    expect(active).toHaveLength(1);
    expect(active[0]!.ts).toBe(firstTs);
    // The refusal is the gate's — a blocked outcome naming the field — not
    // an append throw after the retirement already committed.
    expect(threw).toBeUndefined();
    expect(outcome?.action).toBe("blocked");
    expect(outcome?.reason).toBe("credential_in_metadata");
    expect(outcome?.hint ?? "").toContain("files");
  });

  test("control characters in files are blocked at the same preflight as kw", async () => {
    const first = await write(
      "This site's fallback VAT rate is 2150 basis points (VAT_BPS).",
    );
    expect(first.action).toBe("promoted");
    const firstTs = first.action === "promoted" ? first.ts : "";

    let threw: unknown;
    let outcome: Awaited<ReturnType<typeof write>> | undefined;
    try {
      outcome = await write(
        "This site's fallback VAT rate is 1900 basis points (VAT_BPS).",
        { files: ["src/a\u0000b.py"] },
      );
    } catch (err) {
      threw = err;
    }

    const active = (await loadAll()).filter(isActive);
    expect(active).toHaveLength(1);
    expect(active[0]!.ts).toBe(firstTs);
    expect(threw).toBeUndefined();
    expect(outcome?.action).toBe("blocked");
    expect(outcome?.reason).toBe("invalid_metadata");
    expect(outcome?.hint ?? "").toContain("files");
  });

  test("the secret guard stays: the store choke point still refuses credential-shaped files", async () => {
    // The preflight is the first line, not the only one: a caller that
    // bypasses the gate still hits the throw at the single write point.
    await expect(
      appendMemory({
        type: "learning",
        scope: "site-config",
        content: "a fact about the board sync",
        files: [CREDENTIAL_PATH],
      }),
    ).rejects.toThrow(/credential-shaped/);
  });
});
