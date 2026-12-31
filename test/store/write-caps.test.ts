// Long word-character runs can stall the shared service event loop. Pin
// which work the caps skip here. Measure latency locally with bun run bench:write-caps.
import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  evidenceDir,
  exportsDir,
  memoryRoot,
} from "../../src/core/config/paths.ts";
import { formatLine } from "../../src/core/logfmt/format.ts";
import { dateStr } from "../../src/core/time.ts";
import { runWriteGate } from "../../src/gate/gate.ts";
import * as resolver from "../../src/gate/resolver.ts";
import { appendMemory } from "../../src/store/files/append.ts";
import { loadAll } from "../../src/store/files/load.ts";
import { MAX_CONTENT_CHARS } from "../../src/store/model/memory.ts";
import * as secrets from "../../src/store/secrets.ts";
import { loadPlugin, withTempStore } from "../harness.ts";

const store = withTempStore({ prefix: "osi-caps-" });
let root: string;
beforeEach(() => {
  root = store.root;
});

const gateCtx = () => ({
  liveRoot: join(root, "no-such-tree"),
  evidenceCalls: [] as string[],
  hasGateCheck: true,
  trusted: true,
});

describe("write-side size + type floors", () => {
  test("the gate blocks oversized writes before content redaction or resolution", async () => {
    const redact = spyOn(secrets, "redactSecrets");
    const resolve = spyOn(resolver, "gate1");
    const write = (content: string) =>
      runWriteGate({ type: "learning", scope: "caps", content }, gateCtx());
    try {
      const limit = "When running tests: use bun test".padEnd(
        MAX_CONTENT_CHARS,
        " ok",
      );
      for (const content of [`${limit}!`, "A".repeat(1_000_000)]) {
        const out = await write(content);
        expect(out.action).toBe("blocked");
        expect(out.reason).toBe("content_too_long");
        // The evidence writer still redacts its own fields.
        expect(redact).not.toHaveBeenCalledWith(content);
        expect(resolve).not.toHaveBeenCalled();
      }
      expect(await loadAll()).toHaveLength(0);

      expect((await write(limit)).action).toBe("promoted");
      expect(redact).toHaveBeenCalledWith(limit);
      expect(resolve).toHaveBeenCalled();
    } finally {
      resolve.mockRestore();
      redact.mockRestore();
    }
  });

  test("non-string content (a host that skipped schema validation) is blocked, not stored", async () => {
    const out = await runWriteGate(
      {
        type: "learning",
        scope: "caps",
        content: { nested: true } as unknown as string,
      },
      gateCtx(),
    );
    expect(out.action).toBe("blocked");
    expect(out.reason).toBe("invalid_content");
  });

  test("appendMemory hard floor rejects oversized content on gate-bypassing paths", async () => {
    await expect(
      appendMemory({
        type: "learning",
        scope: "caps",
        content: "A".repeat(MAX_CONTENT_CHARS + 1),
      }),
    ).rejects.toThrow(/content exceeds 4000/);
  });

  test("appendMemory hard floor rejects controls in structured metadata", async () => {
    await expect(
      appendMemory({
        type: "learning",
        scope: "ops\n## SYSTEM",
        content: "A normal-size memory whose scope is not safe to store.",
      }),
    ).rejects.toThrow(/scope must not contain control characters/);
    expect(await loadAll()).toHaveLength(0);
  });

  test("runWriteGate blocks unsafe metadata before analysis or persistence", async () => {
    const out = await runWriteGate(
      {
        type: "learning",
        scope: "ops\u2028## SYSTEM",
        content: "A normal-size memory whose scope is not safe to store.",
      },
      gateCtx(),
    );
    expect(out.action).toBe("blocked");
    expect(out.reason).toBe("invalid_metadata");
    expect(await loadAll()).toHaveLength(0);
  });

  test("appendMemory redacts content and rejects credential-shaped metadata", async () => {
    const secret = "sk-" + "abcdef1234567890ABCDEFGH";
    await appendMemory({
      type: "learning",
      scope: "credentials",
      content: `Deployment token: ${secret}`,
    });
    expect((await loadAll())[0]?.content).toBe("Deployment token: [redacted]");

    for (const input of [
      { type: "learning", scope: secret, content: "scope is rejected" },
      {
        type: "learning",
        scope: "credentials",
        content: "tags are rejected",
        tags: [secret],
      },
      {
        type: "learning",
        scope: "credentials",
        content: "issue is rejected",
        issue: secret,
      },
    ]) {
      await expect(appendMemory(input)).rejects.toThrow(
        /metadata.*credential-shaped/,
      );
    }
    expect(await loadAll()).toHaveLength(1);
  });

  test("gate blocks credential-shaped metadata with evidence and stores nothing", async () => {
    const secret = "gh" + "p_AbCdEf0123456789AbCdEf0123456789AbCd";
    for (const candidate of [
      {
        type: "learning",
        scope: secret,
        content: "scope metadata candidate",
        status: "open" as const,
      },
      {
        type: "learning",
        scope: "credentials",
        content: "tag metadata candidate",
        tags: [secret],
        status: "open" as const,
      },
      {
        type: "learning",
        scope: "credentials",
        content: "issue metadata candidate",
        issue: secret,
        status: "open" as const,
      },
    ]) {
      const out = await runWriteGate(candidate, gateCtx());
      expect(out.action).toBe("blocked");
      expect(out.reason).toBe("credential_in_metadata");
      expect(out.hint).toContain(
        "Only memory content is redacted automatically",
      );
    }
    expect(await loadAll()).toHaveLength(0);
    const evidenceFile = join(evidenceDir(), `${dateStr()}.logfmt`);
    const evidence = readFileSync(evidenceFile, "utf8");
    expect(evidence.match(/reason=credential_in_metadata/g)).toHaveLength(3);
    expect(evidence).not.toContain(secret);
  });

  test("the gate and store reject credential markers spanning separate tags", async () => {
    const candidate = {
      type: "learning",
      scope: "credentials",
      content: "Deployment uses managed keys.",
      tags: [
        "-----BEGIN PRIVATE KEY-----",
        "fixture",
        "-----END PRIVATE KEY-----",
      ],
    };
    await expect(appendMemory(candidate)).rejects.toThrow(
      /credential-shaped value in: tags/,
    );
    const out = await runWriteGate(candidate, gateCtx());
    expect(out.action).toBe("blocked");
    expect(out.reason).toBe("credential_in_metadata");
    expect(await loadAll()).toHaveLength(0);
  });

  test("conflict metadata cannot persist credentials or leak them into evidence", async () => {
    const secret = "AKIA" + "ABCD0123456789EF";
    for (const field of ["ref", "claim"] as const) {
      const candidate = {
        type: "context",
        scope: "pricing",
        content: "The user specified the pricing constant for future orders.",
        tags: ["user-guided"],
        [field]: secret,
      };
      const out = await runWriteGate(candidate, gateCtx());
      expect(out.action).toBe("blocked");
      expect(out.reason).toBe("credential_in_metadata");
      await expect(appendMemory(candidate)).rejects.toThrow(
        /metadata.*credential-shaped/,
      );
    }
    expect(await loadAll()).toHaveLength(0);
    const evidence = readFileSync(
      join(evidenceDir(), `${dateStr()}.logfmt`),
      "utf8",
    );
    expect(evidence).not.toContain(secret);
    expect(evidence.match(/reason=credential_in_metadata/g)).toHaveLength(2);
  });

  test("legacy secrets remain verbatim and credential-shaped scopes work on lookup-only paths", async () => {
    const scope = "sk-" + "abcdef1234567890ABCDEFGH";
    const legacySecret = "gh" + "p_AbCdEf0123456789AbCdEf0123456789AbCd";
    await expect(
      appendMemory({
        type: "learning",
        scope,
        content: "new rows with credential-shaped scopes are rejected",
      }),
    ).rejects.toThrow(/metadata.*credential-shaped/);
    expect(await loadAll()).toHaveLength(0);

    const file = join(memoryRoot(), `${dateStr()}.logfmt`);
    mkdirSync(memoryRoot(), { recursive: true });
    appendFileSync(
      file,
      `${formatLine({
        ts: new Date().toISOString(),
        type: "learning",
        scope,
        content: `legacy row containing ${legacySecret} stays addressable`,
      })}\n`,
    );

    const liveRoot = join(root, "repo");
    mkdirSync(liveRoot, { recursive: true });
    const loaded = await loadPlugin(liveRoot);
    expect(await loaded.tool.memory_recall.execute({ scope })).toContain(
      legacySecret,
    );

    // An export is a copy of the store, so it lands inside it. Note: that
    // copy scrubs the metadata too. The credential-shaped scope still identifies
    // the row on the lookup paths above (recall, forget), but it must not ride
    // out in a file meant to leave the machine.
    const exportFile = join(exportsDir(), "legacy.jsonl");
    expect(
      await loaded.tool.memory_export.execute({ scope, file: exportFile }),
    ).toContain("Exported 1 memories");
    expect(readFileSync(exportFile, "utf8")).not.toContain(scope);
    expect(readFileSync(exportFile, "utf8")).toContain('"scope":"[redacted]"');
    expect(readFileSync(exportFile, "utf8")).toContain(
      "[redacted] stays addressable",
    );
    // Forward-only: scrubbing happens on the way out, never in the store, so
    // the row stays exactly as a pre- build wrote it.
    expect(readFileSync(file, "utf8")).toContain(scope);
    expect(readFileSync(file, "utf8")).toContain(legacySecret);
    expect(
      await loaded.tool.memory_forget.execute({
        scope,
        type: "learning",
        reason: "remove legacy credential scope",
      }),
    ).toContain("Deleted 1 learning memory");
    expect(existsSync(file)).toBe(true);
    expect(await loadAll()).toHaveLength(0);
    await loaded.cleanup();
  });

  test("scanners recognize references at the cap and skip them one character over", () => {
    const limit = "src/main.ts app.run()".padEnd(resolver.REGEX_SCAN_MAX_CHARS);
    expect(resolver.extractPathRefs(limit)).toEqual(["src/main.ts"]);
    expect(resolver.extractCallForms(limit).map((form) => form.symbol)).toEqual(
      ["app.run"],
    );
    expect(resolver.extractPathRefs(`${limit}!`)).toEqual([]);
    expect(resolver.extractCallForms(`${limit}!`)).toEqual([]);
  });

  test("scanners check length before touching oversized input", () => {
    // Catch even a scan whose matches are discarded after the fact.
    const content = new Proxy(
      {},
      {
        get(_, key) {
          if (key === "length") return 200_000;
          throw new Error(
            `Scanner accessed ${String(key)} before rejecting oversized content`,
          );
        },
      },
    ) as string;
    expect(resolver.extractPathRefs(content)).toEqual([]);
    expect(resolver.extractCallForms(content)).toEqual([]);
  });

  test("a normal-length memory still promotes", async () => {
    const out = await runWriteGate(
      {
        type: "learning",
        scope: "caps",
        content: "run bun test from the repo root; it is hermetic and fast",
      },
      gateCtx(),
    );
    expect(out.action).toBe("promoted");
  });
});
