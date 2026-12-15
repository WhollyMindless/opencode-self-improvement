// Regression (review round 2, finding A): the injection builder threads the
// caller's session rows into selectRelevant but passed an undefined sid, so the
// shared visibility filter resolved the AMBIENT reader (readerFromSid(undefined)
// -> readerForAmbient). The session.context hook even documents the ambient
// setCurrent as "legacy bookkeeping only, never the identity this flow filters
// with" — yet the shared selection re-read it. With another session current (a
// different repo) the caller's own rows were filtered out and the whole
// relevance block dropped. Base filtered caller-supplied rows with isInjectable
// only, so the block rode with either session current. This drives the real
// epochs object (prompt + deliver) with a second session ambient — the exact
// shape the reviewer reproduced.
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
