// Regression tests for #847: an explicit "remember this" from the user must be
// saved on the first try and protected from agent replace/delete, while
// unsupported agent guesses are still refused and a user-stated memory costs no
// extra prompt space.
//
// Two mechanisms, one idea — a user-intent statement is grounded by the user,
// not by the code:
//   * `preference`/`decision` types are exempt from the empirical-grounding
//     rule (you cannot ground a preference by reading code), so the ticket's
//     bare repro saves on the first try.
//   * the explicit `userStated` argument records "the user said this" as
//     USER_STATED_TAG (below as the literal, so this file loads against the
//     pre-fix base for the red/green pair) and protects the row: update/forget
//     refuse it and an inferred write may not retire it. Raw `tags` input is
//     reserved against it, so the provenance is unforgeable.
import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { formatMemory } from "../../src/inject/format.ts";
import { valueConflicts } from "../../src/gate/value-conflict.ts";
import { loadAll } from "../../src/store/files/load.ts";
import type { Memory } from "../../src/store/model/memory.ts";
import { isActive } from "../../src/store/model/predicates.ts";
import { loadPlugin, withTempStore } from "../harness.ts";

// Mirrors USER_STATED_TAG; a literal keeps this file loadable on the base.
const USER_STATED = "user-stated";

const mem = (
  ts: string,
  content: string,
  extra: Partial<Memory> = {},
): Memory =>
  ({
    ts,
    type: "context",
    scope: "config",
    content,
    status: "settled",
    ...extra,
  }) as Memory;

describe("#847 user-stated memory", () => {
  const store = withTempStore({ prefix: "osi-user-stated-" });

  async function freshProject() {
    const repo = join(store.root, "orchard");
    mkdirSync(repo);
    return loadPlugin(repo, { autoCapture: false });
  }

  test("AC1 red/green: the ticket repro saves on the first try", async () => {
    const plugin = await freshProject();
    try {
      // The ticket's exact repro: fresh empty store, one call, no grounding.
      const saved = await plugin.tools.memory_remember.execute(
        {
          type: "preference",
          scope: "style",
          content: "The user prefers short commit messages.",
        },
        { sessionID: "opens-with-remember", callID: "remember-1" },
      );
      expect(saved.content).toContain("Remembered");
      expect(saved.content).not.toContain("ambiguous_memory");
      expect((await loadAll()).find(isActive)?.content).toBe(
        "The user prefers short commit messages.",
      );
    } finally {
      await plugin.cleanup();
    }
  });

  test("AC1: an explicit userStated attestation is saved and marked", async () => {
    const plugin = await freshProject();
    try {
      const saved = await plugin.tools.memory_remember.execute(
        {
          type: "context",
          scope: "style",
          content: "The user prefers short commit messages.",
          userStated: true,
        },
        { sessionID: "attested", callID: "remember-1" },
      );
      expect(saved.content).toContain("Remembered");
      const row = (await loadAll()).find(isActive);
      expect(row?.tags).toContain(USER_STATED);
    } finally {
      await plugin.cleanup();
    }
  });

  test("AC3: an unsupported agent guess is still refused (no provenance)", async () => {
    const plugin = await freshProject();
    try {
      // A bare claim about code behaviour still faces the grounding rule.
      const blocked = await plugin.tools.memory_remember.execute(
        {
          type: "pattern",
          scope: "tests",
          content: "This repo uses bun test to run its tests.",
        },
        { sessionID: "guessing", callID: "remember-1" },
      );
      expect(blocked.content).toContain("ambiguous_memory");
      expect((await loadAll()).find(isActive)).toBeUndefined();
    } finally {
      await plugin.cleanup();
    }
  });

  test("AC3: a forged user-stated tag in raw input is stripped, not granted", async () => {
    const plugin = await freshProject();
    try {
      const saved = await plugin.tools.memory_remember.execute(
        {
          type: "context",
          scope: "pricing",
          content: "A claim about pricing.",
          tags: [USER_STATED, "pricing"],
          status: "open",
        },
        { sessionID: "forging", callID: "remember-1" },
      );
      expect(saved.content).toContain("Remembered");
      const row = (await loadAll()).find(isActive);
      // The reserved provenance is dropped from raw tags; ordinary tags survive.
      expect(row?.tags).not.toContain(USER_STATED);
      expect(row?.tags).toContain("pricing");
    } finally {
      await plugin.cleanup();
    }
  });

  test("AC2: the agent cannot replace a user-stated memory", async () => {
    const plugin = await freshProject();
    try {
      await plugin.tools.memory_remember.execute(
        {
          type: "preference",
          scope: "style",
          content: "The user prefers short commit messages.",
          userStated: true,
        },
        { sessionID: "protect-update", callID: "remember-1" },
      );
      const upd = await plugin.tools.memory_update.execute(
        {
          type: "preference",
          scope: "style",
          query: "short commit",
          content: "The user prefers long commit messages.",
        },
        { sessionID: "protect-update", callID: "update-1" },
      );
      expect(upd.content).toContain("user-stated");
      expect(upd.content).toContain("blocked");
      // The row stands exactly as the user stated it.
      const row = (await loadAll()).find(isActive);
      expect(row?.content).toBe("The user prefers short commit messages.");
      expect(row?.tags).toContain(USER_STATED);
    } finally {
      await plugin.cleanup();
    }
  });

  test("AC2: the agent cannot delete a user-stated memory", async () => {
    const plugin = await freshProject();
    try {
      await plugin.tools.memory_remember.execute(
        {
          type: "preference",
          scope: "style",
          content: "The user prefers short commit messages.",
          userStated: true,
        },
        { sessionID: "protect-forget", callID: "remember-1" },
      );
      const forget = await plugin.tools.memory_forget.execute(
        { scope: "style", type: "preference", reason: "agent cleanup" },
        { sessionID: "protect-forget", callID: "forget-1" },
      );
      expect(forget.content).toContain("Preserved");
      expect(forget.content).toContain("Nothing was deleted");
      // The row survives the agent's forget.
      expect((await loadAll()).find(isActive)?.content).toBe(
        "The user prefers short commit messages.",
      );
    } finally {
      await plugin.cleanup();
    }
  });

  test("AC3: a user-stated memory costs no extra prompt space", () => {
    const base = {
      ts: "2026-01-01T00:00:00.000Z",
      type: "preference",
      scope: "style",
      content: "The user prefers short commit messages.",
      status: "settled",
    } as unknown as Memory;
    const stated = { ...base, tags: [USER_STATED] } as unknown as Memory;
    // The provenance tag is never rendered: byte-identical injected line.
    expect(formatMemory(stated)).toBe(formatMemory(base));
    expect(formatMemory(stated)).not.toContain("user-stated");
  });

  test("AC2: an inferred write never retires a user-stated row", () => {
    const old = mem(
      "2026-10-01T09:00:00.000Z",
      "This site's fallback VAT rate is 2150 basis points.",
      { tags: [USER_STATED] },
    );
    const fix = mem(
      "2026-10-02T09:00:00.000Z",
      "This site's fallback VAT rate is 1900 basis points.",
    );
    // An ordinary (inferred) candidate may not bury what the user stated.
    expect(valueConflicts(fix, [old])).toEqual([]);
    // A user-stated candidate may retire it (the user is the stronger claim).
    const statedFix = { ...fix, tags: [USER_STATED] };
    expect(valueConflicts(statedFix, [old]).length).toBe(1);
  });
});
