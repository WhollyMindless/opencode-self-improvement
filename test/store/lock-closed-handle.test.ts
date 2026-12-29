// The handle, not the store: what happens when a connection is closed while
// its own acquisition is still waiting.
//
// An acquisition that backs off under contention has NOT entered a section, and
// this module is allowed to close any connection that is not holding a section
// — `closeAllLockDatabases` on teardown does exactly that, and the LRU cache
// does it on eviction. The retry loop is then left holding a closed database,
// and the failure it raises carries a Node code with no SQLite number at all,
// which is a third class beside "someone holds it" and "the file moved": it is
// repaired by reopening, not by waiting and not by refusing.
//
// Everything here is driven through the module's reachable surface — a rival
// process that really holds the kernel lock, and the exported teardown that
// closes the handle mid-retry — so the classification is proven by the write
// that needed it, not only by a predicate answering for an error object.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  closeAllLockDatabases,
  heldLockDatabases,
  isClosedLockHandle,
  isLockContention,
  isStaleLockHandle,
  lockDatabaseFor,
  withStoreLock,
} from "../../src/store/lock.ts";
import { driveLock } from "../helpers/drive-lock.ts";
import { childHolder } from "../helpers/hold-cross-process.ts";
import { removeStore } from "../helpers/remove-store.ts";

const roots: string[] = [];
function tmp(): string {
  const root = mkdtempSync(join(tmpdir(), "osi-lock-closed-"));
  roots.push(root);
  return root;
}
afterEach(() => {
  closeAllLockDatabases();
  for (const r of roots.splice(0)) removeStore(r);
});

const BUDGET_MS = 6000;

// Close a cached connection on a real SQLite backoff. A second backoff
// with the rival still holding the lock proves the writer reconnected.
async function closeDuringRetry(file: string, closes: 1 | 2) {
  const dbPath = lockDatabaseFor(file);
  const watchdog = AbortSignal.timeout(10_000);
  const holder = await childHolder(file, undefined, watchdog);
  let release: ReturnType<typeof holder.release> | undefined;
  let ran = 0;
  const { result, timerSteps } = await driveLock(
    () =>
      withStoreLock(
        file,
        async () => {
          ran++;
          return "section-ran";
        },
        { timeoutMs: BUDGET_MS },
      ),
    async (step) => {
      if (step > 2) return;
      expect(heldLockDatabases()).toContain(dbPath);
      if (step <= closes) {
        closeAllLockDatabases();
        expect(heldLockDatabases()).not.toContain(dbPath);
      } else {
        // Do not spend virtual retries while the real child is exiting.
        release = holder.release();
        await release;
      }
    },
  ).finally(() => release ?? holder.release());
  if (watchdog.aborted)
    throw new Error(
      "Timed out waiting for the lock holder to exit during retry",
    );
  expect(timerSteps).toBe(2);
  return { result, ran };
}

describe("closed lock handle", () => {
  test("a handle closed under a live retry reconnects and completes the write", async () => {
    const { result, ran } = await closeDuringRetry(join(tmp(), "a.logfmt"), 1);
    expect(result).toEqual({ value: "section-ran" });
    expect(ran).toBe(1);
  });

  test("genuine contention still backs off, reports the deadline, and never runs the writer", async () => {
    // The closed-handle class must not become a way to treat every failure as
    // repairable. Someone else holding the lock is not a broken connection:
    // waiting is the only correct answer, and waiting past the budget is a
    // refusal the caller hears — never a section that ran unlocked.
    const file = join(tmp(), "contended.logfmt");
    const watchdog = AbortSignal.timeout(10_000);
    const holder = await childHolder(file, undefined, watchdog);
    const events: string[] = [];
    let ran = 0;
    try {
      const { result, timerSteps, waited } = await driveLock(() =>
        withStoreLock(
          file,
          async () => {
            ran++;
            return "section-ran";
          },
          { timeoutMs: 250, onEvent: (event) => events.push(event) },
        ),
      );
      expect(timerSteps).toBeGreaterThan(0);
      expect(waited).toBe(250);
      if (!("error" in result)) throw new Error("expected a lock refusal");
      expect(result.error).toContain("memory store is busy");
      expect(result.error).not.toMatch(
        /database is not open|store lock unavailable/,
      );
    } finally {
      await holder.release();
    }
    expect(watchdog.aborted, "lock holder timed out before exit").toBe(false);
    expect(ran).toBe(0);
    expect(events).toEqual(["timeout"]);
    // Nothing was poisoned on the way out: the next writer takes the lock.
    expect(
      await withStoreLock(file, async () => "next", { timeoutMs: BUDGET_MS }),
    ).toBe("next");
  });

  test("a second closed handle after the repair surfaces its code", async () => {
    // Reopening is one-shot per acquisition. Whatever keeps taking the handle
    // away — a teardown in a loop, a store being deleted under a live session —
    // the second failure is reported, code and all, rather than spending the
    // budget reopening forever.
    const file = join(tmp(), "a.logfmt");
    const { result, ran } = await closeDuringRetry(file, 2);
    if (!("error" in result))
      throw new Error("expected a second close to fail");
    expect(result.error).toContain("ERR_INVALID_STATE");
    expect(result.error).toContain("store lock unavailable");
    expect(ran).toBe(0);
    // Reported, not wedged: with the rival gone the store writes normally.
    expect(
      await withStoreLock(file, async () => "next", { timeoutMs: BUDGET_MS }),
    ).toBe("next");
  });

  test("an unrelated error surfaced by the repair surfaces instead of looping", async () => {
    // The repair reopens, and the reopen can meet something that is nobody
    // holding the lock and not a closed handle either. It must surface as
    // itself: no busy refusal, no section running unlocked, and no second
    // attempt — the budget is not a licence to retry a vandalised database.
    const file = join(tmp(), "a.logfmt");
    const dbPath = lockDatabaseFor(file);
    let ran = 0;
    const watchdog = AbortSignal.timeout(10_000);
    const holder = await childHolder(file, undefined, watchdog);
    let message: string;
    try {
      const { result, timerSteps } = await driveLock(
        () =>
          withStoreLock(
            file,
            async () => {
              ran++;
              return "section-ran";
            },
            { timeoutMs: BUDGET_MS },
          ),
        (attempt) => {
          if (attempt !== 1) return;
          // Corrupt the file only once the real holder forced a backoff.
          writeFileSync(dbPath, "this is not a sqlite database file");
          closeAllLockDatabases();
        },
      );
      expect(timerSteps).toBe(1);
      if (!("error" in result)) throw new Error("expected a failed reopen");
      message = result.error;
    } finally {
      await holder.release();
    }
    expect(watchdog.aborted, "lock holder timed out before exit").toBe(false);
    expect(message).toMatch(
      /not a database|corrupt|malformed|CANTOPEN|IOERR|EACCES|EPERM|EBUSY/i,
    );
    // Neither of the two refusals this loop knows how to repair: the damage was
    // reported as itself.
    expect(message).not.toMatch(/busy/);
    expect(message).not.toMatch(/database is not open/);
    expect(ran).toBe(0);
  });

  test("the closed-handle class stays separate from busy and stale", () => {
    // The predicate table. The behaviours above are driven for real, but the
    // boundary — which class owns which shape — is not scheduling-dependent, so
    // it gets pinned directly: a shape with no number in it belongs to the
    // reopen class alone, and every shape that carries a number keeps the owner
    // it had.
    const shape = (props: Record<string, unknown>) =>
      Object.assign(new Error("boom"), props);
    // Measured on both runtimes: `code` only, no `errcode`, no `errno`.
    const closed = shape({ code: "ERR_INVALID_STATE" });
    expect(isClosedLockHandle(closed)).toBe(true);
    expect(isLockContention(closed)).toBe(false);
    expect(isStaleLockHandle(closed)).toBe(false);
    // Busy family: waited for, never reopened.
    expect(isClosedLockHandle(shape({ code: "SQLITE_BUSY", errno: 5 }))).toBe(
      false,
    );
    expect(
      isClosedLockHandle(shape({ code: "SQLITE_BUSY_RECOVERY", errno: 261 })),
    ).toBe(false);
    expect(isClosedLockHandle({ errcode: 5 })).toBe(false);
    // Stale-handle family: repaired, but by its own recogniser.
    expect(
      isClosedLockHandle(shape({ code: "SQLITE_IOERR_VNODE", errno: 266 })),
    ).toBe(false);
    expect(isClosedLockHandle({ errno: 266 })).toBe(false);
    expect(
      isStaleLockHandle(shape({ code: "SQLITE_IOERR_VNODE", errno: 266 })),
    ).toBe(true);
    // Unrecognised: thrown, with its own code, by every classifier.
    expect(isClosedLockHandle(new Error("boom"))).toBe(false);
    expect(isClosedLockHandle({})).toBe(false);
    expect(isClosedLockHandle(undefined)).toBe(false);
    expect(isClosedLockHandle(shape({ code: "ERR_INVALID_HANDLE" }))).toBe(
      false,
    );
    expect(
      isClosedLockHandle(shape({ code: "SQLITE_READONLY", errcode: 8 })),
    ).toBe(false);
    expect(isClosedLockHandle(shape({ code: 7 }))).toBe(false);
  });
});
