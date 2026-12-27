// Regression tests: an explicit "remember this" from the user must be saved on
// the first try and protected from agent replace/delete, while unsupported
// agent guesses are still refused and a user-stated memory costs no extra
// prompt space.
//
// One mechanism — the user's own words are grounded by the user, not by the
// code: the explicit `userStated` argument records "the user said this" as
// USER_STATED_TAG (below as the literal) — it exempts the row from the
// empirical-grounding rule (saved on the first try), merges onto the stored row
// when a restatement collapses into it, and protects the row: update/forget
// refuse it, an inferred write may not retire it, and the GATE-2 drift and
// canonical retirement plans skip it. Raw `tags` input is
// reserved against it, so the provenance is unforgeable.
import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { canonicalFile, memoryRoot } from "../../src/core/config/paths.ts";
import { formatLine } from "../../src/core/logfmt/format.ts";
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

  // Seed a stored row carrying the user-stated provenance directly (the
  // "seeded user-stated row"): a no-repo stamp keeps it visible to the
  // session's reader, like any legacy row.
  const seedStated = (
    ts: string,
    type: string,
    scope: string,
    content: string,
  ): void => {
    const file = join(memoryRoot(), `${ts.split("T")[0]}.logfmt`);
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(
      file,
      `${formatLine({ ts, type, scope, content, tags: USER_STATED })}\n`,
    );
  };

  test("AC1 red/green: the ticket repro saves on the first try", async () => {
    const plugin = await freshProject();
    try {
      // The ticket's repro, with the attestation that records it: fresh empty
      // store, one call, no grounding.
      const saved = await plugin.tools.memory_remember.execute(
        {
          type: "preference",
          scope: "style",
          content: "The user prefers short commit messages.",
          userStated: true,
        },
        { sessionID: "opens-with-remember", callID: "remember-1" },
      );
      expect(saved.content).toContain("Remembered");
      expect(saved.content).not.toContain("ambiguous_memory");
      const row = (await loadAll()).find(isActive);
      expect(row?.content).toBe("The user prefers short commit messages.");
      expect(row?.tags).toContain(USER_STATED);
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

  test("AC3: an agent guess filed as preference or decision is still refused", async () => {
    const plugin = await freshProject();
    try {
      // The memory type is not a user signal: an agent guess with no
      // attestation, refs or engagement faces the grounding rule whatever
      // its type says.
      const blocked = await plugin.tools.memory_remember.execute(
        {
          type: "preference",
          scope: "style",
          content: "The team probably wants to skip integration tests.",
        },
        { sessionID: "guessing-type", callID: "remember-1" },
      );
      expect(blocked.content).toContain("ambiguous_memory");
      const blocked2 = await plugin.tools.memory_remember.execute(
        {
          type: "decision",
          scope: "style",
          content: "The team probably decided to ship on Fridays.",
        },
        { sessionID: "guessing-type", callID: "remember-2" },
      );
      expect(blocked2.content).toContain("ambiguous_memory");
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

  test("AC2: an attested restatement merges provenance into the stored row", async () => {
    const plugin = await freshProject();
    try {
      // A stored row without the attestation (an open planning row: exempt
      // from grounding, but not user-stated).
      const first = await plugin.tools.memory_remember.execute(
        {
          type: "preference",
          scope: "style",
          content: "The user prefers short commit messages.",
          status: "open",
        },
        { sessionID: "collapse-prov", callID: "remember-1" },
      );
      expect(first.content).toContain("Remembered");
      const before = (await loadAll()).find(isActive);
      expect(before?.tags ?? []).not.toContain(USER_STATED);
      // The same statement returns with the attestation: the write collapses
      // into the stored row, and the confirmation must land on that row —
      // not be dropped with the duplicate.
      const second = await plugin.tools.memory_remember.execute(
        {
          type: "preference",
          scope: "style",
          content: "The user prefers short commit messages.",
          userStated: true,
        },
        { sessionID: "collapse-prov", callID: "remember-2" },
      );
      expect(second.content).toContain("Duplicate ignored");
      const row = (await loadAll()).find(isActive);
      expect(row?.tags).toContain(USER_STATED);
      // The confirmed row is protected: the agent's forget cannot delete it.
      const forget = await plugin.tools.memory_forget.execute(
        { scope: "style", type: "preference", reason: "agent cleanup" },
        { sessionID: "collapse-prov", callID: "forget-1" },
      );
      expect(forget.content).toContain("Preserved");
      expect((await loadAll()).find(isActive)?.content).toBe(
        "The user prefers short commit messages.",
      );
    } finally {
      await plugin.cleanup();
    }
  });

  test("AC2: a session-scoped restatement never stamps the durable row", async () => {
    const plugin = await freshProject();
    try {
      // A durable row stored without the attestation.
      const first = await plugin.tools.memory_remember.execute(
        {
          type: "preference",
          scope: "style",
          content: "The user prefers short commit messages.",
          status: "open",
        },
        { sessionID: "collapse-session", callID: "remember-1" },
      );
      expect(first.content).toContain("Remembered");
      // The same statement returns session-scoped WITH the attestation: it
      // collapses into the durable row, but the confirmation dies at
      // compaction — the volatile lane stores no row, so the durable row must
      // not gain the protection.
      const second = await plugin.tools.memory_remember.execute(
        {
          type: "preference",
          scope: "style",
          content: "The user prefers short commit messages.",
          userStated: true,
          session: true,
        },
        { sessionID: "collapse-session", callID: "remember-2" },
      );
      expect(second.content).toContain("Duplicate ignored");
      const row = (await loadAll()).find(isActive);
      expect(row?.tags ?? []).not.toContain(USER_STATED);
    } finally {
      await plugin.cleanup();
    }
  });

  test("AC2: a repo-local restatement never stamps the global row", async () => {
    const plugin = await freshProject();
    try {
      // A global row (visible to every repo) stored without the attestation.
      const first = await plugin.tools.memory_remember.execute(
        {
          type: "preference",
          scope: "style",
          content: "The user prefers short commit messages.",
          global: true,
          status: "open",
        },
        { sessionID: "collapse-global", callID: "remember-1" },
      );
      expect(first.content).toContain("Remembered");
      // A repo-local restatement WITH the attestation does not collapse onto
      // the global row: the confirmation's destination is this repo's row, so
      // the write is stored here — the global copy stays untouched and
      // unmarked, and the user's explicit save lands in its own destination.
      const second = await plugin.tools.memory_remember.execute(
        {
          type: "preference",
          scope: "style",
          content: "The user prefers short commit messages.",
          userStated: true,
        },
        { sessionID: "collapse-global", callID: "remember-2" },
      );
      expect(second.content).toContain("Remembered");
      const rows = (await loadAll()).filter(isActive);
      expect(rows).toHaveLength(2);
      const globalRow = rows.find((m) => (m.repo ?? "global") === "global");
      const localRow = rows.find((m) => (m.repo ?? "global") !== "global");
      expect(globalRow?.tags ?? []).not.toContain(USER_STATED);
      expect(localRow?.tags).toContain(USER_STATED);
      // Through forget: the agent's cleanup deletes the unprotected global
      // row but cannot touch the user-stated repo-local row — the explicit
      // save survives.
      const forget = await plugin.tools.memory_forget.execute(
        { scope: "style", type: "preference", reason: "agent cleanup" },
        { sessionID: "collapse-global", callID: "forget-1" },
      );
      expect(forget.content).toContain("Preserved 1 user-stated");
      const after = (await loadAll()).filter(isActive);
      expect(after).toHaveLength(1);
      expect(after[0]?.tags).toContain(USER_STATED);
      expect(after[0]?.content).toBe("The user prefers short commit messages.");
    } finally {
      await plugin.cleanup();
    }
  });

  test("AC2: a global user-stated write is not swallowed by a repo-local duplicate", async () => {
    const plugin = await freshProject();
    try {
      // A repo-local row stored without the attestation.
      const first = await plugin.tools.memory_remember.execute(
        {
          type: "preference",
          scope: "style",
          content: "The user prefers short commit messages.",
          status: "open",
        },
        { sessionID: "collapse-local", callID: "remember-1" },
      );
      expect(first.content).toContain("Remembered");
      // The same statement returns with global: true and the attestation:
      // the only twin lives in a different destination, so the write must not
      // collapse into it — the explicit global save is stored globally with
      // the user-stated tag and the local row is left untouched.
      const second = await plugin.tools.memory_remember.execute(
        {
          type: "preference",
          scope: "style",
          content: "The user prefers short commit messages.",
          global: true,
          userStated: true,
        },
        { sessionID: "collapse-local", callID: "remember-2" },
      );
      expect(second.content).toContain("Remembered");
      const rows = (await loadAll()).filter(isActive);
      expect(rows).toHaveLength(2);
      const globalRow = rows.find((m) => (m.repo ?? "global") === "global");
      const localRow = rows.find((m) => (m.repo ?? "global") !== "global");
      expect(globalRow?.tags).toContain(USER_STATED);
      expect(localRow?.tags ?? []).not.toContain(USER_STATED);
      // Through forget: the agent's cleanup deletes the unprotected local
      // row but cannot touch the user-stated global row — the explicit save
      // survives in the destination the user asked for.
      const forget = await plugin.tools.memory_forget.execute(
        { scope: "style", type: "preference", reason: "agent cleanup" },
        { sessionID: "collapse-local", callID: "forget-1" },
      );
      expect(forget.content).toContain("Preserved 1 user-stated");
      const after = (await loadAll()).filter(isActive);
      expect(after).toHaveLength(1);
      expect(after[0]?.tags).toContain(USER_STATED);
      expect(after[0]?.repo ?? "global").toBe("global");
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

  test("AC2: GATE-2 canonical neutralization never retires a user-stated row", async () => {
    const plugin = await freshProject();
    try {
      // Reviewer repro: a canonical foo/alpha entry, a seeded user-stated
      // "foo beta", and an ordinary write that aligns with the canonical.
      const stated = "2026-10-01T09:00:00.000Z";
      seedStated(stated, "context", "config", "foo beta");
      appendFileSync(
        canonicalFile(),
        `${formatLine({
          ts: "REG-1",
          type: "canonical",
          entity: "foo",
          value: "alpha",
          scope: "config",
          source: "AGENTS.md:42",
        })}\n`,
      );
      const saved = await plugin.tools.memory_remember.execute(
        { type: "context", scope: "config", content: "foo alpha" },
        { sessionID: "gate2-canon", callID: "remember-1" },
      );
      expect(saved.content).toContain("Remembered");
      // The ordinary write landed; the user-stated row is still active.
      const stillActive = (await loadAll())
        .filter(isActive)
        .some((m) => m.ts === stated);
      expect(stillActive).toBe(true);
    } finally {
      await plugin.cleanup();
    }
  });

  test("AC2: GATE-2 drift supersession never retires a user-stated row", async () => {
    const plugin = await freshProject();
    try {
      // The tree drifted under the user-stated row's call form; an ordinary
      // write carrying the new form must not retire the stated row.
      writeFileSync(
        join(store.root, "orchard", "table_manager.ts"),
        "export function save(config, opts) {\n  return [config, opts];\n}\n",
      );
      const stated = "2026-10-01T09:00:00.000Z";
      seedStated(stated, "pattern", "ctl", "use table_manager.save(opts)");
      const saved = await plugin.tools.memory_remember.execute(
        {
          type: "pattern",
          scope: "ctl",
          content: "use table_manager.save(config, opts)",
        },
        { sessionID: "gate2-drift", callID: "remember-1" },
      );
      expect(saved.content).toContain("Remembered");
      // The ordinary write landed; the user-stated row is still active.
      const stillActive = (await loadAll())
        .filter(isActive)
        .some((m) => m.ts === stated);
      expect(stillActive).toBe(true);
    } finally {
      await plugin.cleanup();
    }
  });

  test("AC2: merge_review never retires a user-stated loser", async () => {
    const plugin = await freshProject();
    try {
      // Reviewer repro: a protected row passed as the merge loser must not
      // be superseded — a later forget of the survivor would otherwise leave
      // no active row at all.
      const statedTs = "2026-10-01T09:00:00.000Z";
      const plainTs = "2026-10-02T09:00:00.000Z";
      seedStated(
        statedTs,
        "preference",
        "style",
        "The user prefers short commit messages.",
      );
      // An ordinary twin the agent may legitimately keep as canonical.
      appendFileSync(
        join(memoryRoot(), `${plainTs.split("T")[0]}.logfmt`),
        `${formatLine({
          ts: plainTs,
          type: "preference",
          scope: "style",
          content: "The user prefers short commit messages.",
        })}\n`,
      );
      const refused = await plugin.tools.memory_merge_review.execute(
        { loser: statedTs, survivor: plainTs, reason: "remove duplicate" },
        { sessionID: "merge-stated", callID: "merge-1" },
      );
      expect(refused.content).toContain("user-stated");
      // The consolidation mutation path retires through the same call and
      // is refused by the same guard.
      const refusedConsolidation =
        await plugin.tools.memory_merge_review.execute(
          {
            loser: statedTs,
            survivor: plainTs,
            reason: "remove duplicate",
            consolidate: true,
          },
          { sessionID: "merge-stated", callID: "merge-2" },
        );
      expect(refusedConsolidation.content).toContain("user-stated");
      // Neither call mutated anything: both rows stay active.
      const rows = (await loadAll()).filter(isActive);
      expect(rows).toHaveLength(2);
      expect(
        rows.find((m) => m.ts === statedTs)?.superseded_by,
      ).toBeUndefined();
    } finally {
      await plugin.cleanup();
    }
  });
});
