// The injection builder threads the caller's session rows into selectRelevant
// with the caller's sid, so the shared visibility filter resolves the CALLER's
// reader and never the AMBIENT one (readerFromSid(undefined) ->
// readerForAmbient). The session.context hook documents the ambient setCurrent
// as "legacy bookkeeping only, never the identity this flow filters with" — a
// session filter must not re-read it. With another session current (a different
// repo) the caller's own rows would be filtered out and the whole relevance
// block dropped. This drives the real epochs object (prompt + deliver) with a
// second session ambient.
// Hermetic: temp OPENCODE_MEMORY_DIR, two temp repos.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetState, setCurrent } from "../../src/core/state.ts";
import {
  rememberSessionDir,
  resetSessionScopes,
} from "../../src/identity/repokey.ts";
import { createInjectionEpochs } from "../../src/inject/epochs.ts";
import type { Measured } from "../../src/status/payload.ts";
import { readStatus } from "../../src/status/write.ts";
import { appendMemory } from "../../src/store/files/append.ts";
import { removeStore } from "../helpers/remove-store.ts";

const SID_A = "ses-caller-a";
const SID_B = "ses-caller-b";
const DECISION =
  "The fallback VAT rate for session A is 500 bps per the pricing decision.";
let root: string;
let repoA: string;
let repoB: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "osi-caller-reader-"));
  process.env.OPENCODE_MEMORY_DIR = join(root, "memory");
  repoA = join(root, "repo-a");
  repoB = join(root, "repo-b");
  mkdirSync(repoA, { recursive: true });
  mkdirSync(repoB, { recursive: true });
  resetState();
  resetSessionScopes();
  rememberSessionDir(SID_A, repoA);
  rememberSessionDir(SID_B, repoB);
});

afterEach(() => {
  resetSessionScopes();
  delete process.env.OPENCODE_MEMORY_DIR;
  removeStore(root);
});

describe("the injection builder selects through the caller's reader", () => {
  test("refreshAll follows a moved reader without changing the other session", async () => {
    const sessions = createInjectionEpochs({
      budget: 1200,
      frontierBudget: 3600,
      measuredTurns: new Map(),
      noteHits: async () => {},
    });
    for (const [sessionID, rate] of [
      [SID_A, "500"],
      [SID_B, "700"],
    ]) {
      await appendMemory({
        sessionID,
        type: "decision",
        scope: "pricing",
        tags: ["user-guided"],
        content: `The fallback VAT rate for invoices is ${rate} bps.`,
      });
    }
    // Both readers start in A. Only one moves before the refresh.
    rememberSessionDir(SID_B, repoA);
    for (const sid of [SID_A, SID_B]) {
      await sessions.prompt(sid, "fallback VAT rate for invoices");
      expect(sessions.relevance(sid)).toContain("500 bps");
    }
    const original = sessions.relevance(SID_A);
    rememberSessionDir(SID_B, repoB);
    await sessions.refreshAll();
    expect(sessions.relevance(SID_A)).toBe(original);
    for (const [sid, own, foreign] of [
      [SID_A, "500", "700"],
      [SID_B, "700", "500"],
    ]) {
      const block = sessions.relevance(sid);
      expect(block).toContain(`${own} bps`);
      expect(block).not.toContain(`${foreign} bps`);
      expect((await readStatus(sid))?.block).toBe(block);
      const wire: string[] = [];
      await sessions.deliver(sid, (text) => wire.push(text));
      expect(wire.join("\n")).toContain(`${own} bps`);
      expect(wire.join("\n")).not.toContain(`${foreign} bps`);
    }
  });

  test("a caller's memories ride when a different session is ambient", async () => {
    // A decision stored in session A's repo (stamped repoA by the writer).
    await appendMemory({
      type: "decision",
      scope: "pricing",
      sessionID: SID_A,
      content: DECISION,
    });
    const sessions = createInjectionEpochs({
      budget: 1200,
      frontierBudget: 3600,
      measuredTurns: new Map<string, Measured>(),
      forgetUsage: () => {},
      noteHits: async () => {},
    });
    // Make session B the ambient current — a DIFFERENT repo. The caller is A.
    setCurrent({ sessionID: SID_B, callID: "probe", tool: "grep" });
    // Drive session A's epochs directly (the reviewer's shape): prompt then
    // deliver, while B is ambient.
    await sessions.prompt(SID_A, "session A fallback VAT pricing decision");
    const pushed: string[] = [];
    await sessions.deliver(SID_A, (text) => pushed.push(text));
    const block = pushed
      .filter((t) => t.includes("## Relevant durable memory"))
      .join("\n");
    // Base delivered A's decision with either session current; head dropped the
    // entire relevance block with B current. It must ride.
    expect(block).toContain("fallback VAT rate for session A");
  });
});
