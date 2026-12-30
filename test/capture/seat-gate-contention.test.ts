// The gate's transient-lock classification, pinned shape by shape: the
// classifier is the only decision point between "wait for the seat" and
// "fail open", and a misroute here admits a second pass ungated — the bound
// violation this file exists to prevent. Every shape that carries a lock
// (SQLITE_* names, the numeric result classes, the exact canonical messages)
// and every shape that must NOT read as one (mechanism failures) gets a
// direct pin, plus the two end-to-end behaviors that ride on it: admission
// retries a real busy within its budget, and a release that meets a lock
// retries instead of stranding the claim on the first refusal.
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
  vi,
} from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { driveLock } from "../helpers/drive-lock.ts";
import {
  admitCaptureSeat,
  closeAllGateDatabases,
  contention,
  describeGateError,
  releaseSeatClaim,
} from "../../src/capture/seat-gate.ts";

let root: string;

function gateDbPath(): string {
  return join(root, "memory", ".capture-gate.sqlite");
}

function readClaims(): Array<Record<string, unknown>> {
  const db = new DatabaseSync(gateDbPath(), { readOnly: true });
  try {
    return db
      .prepare(
        "SELECT claim_id, seat_key, holder_pid, acquired_at, expires_at FROM capture_claims",
      )
      .all() as Array<Record<string, unknown>>;
  } finally {
    db.close();
  }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "osi-contention-"));
  process.env.OPENCODE_MEMORY_DIR = join(root, "memory");
});

afterEach(() => {
  closeAllGateDatabases();
  delete process.env.OPENCODE_MEMORY_DIR;
  rmSync(root, { recursive: true, force: true });
});

describe("transient-lock classification", () => {
  test("the busy family reads as contention from every shape that carries it", () => {
    // bun:sqlite puts the extended NAME on code.
    expect(contention({ code: "SQLITE_BUSY" })).toBe(true);
    expect(contention({ code: "SQLITE_BUSY_TIMEOUT" })).toBe(true);
    expect(contention({ code: "SQLITE_BUSY_RECOVERY" })).toBe(true);
    // node:sqlite puts the extended NUMBER on errcode; plain busy is 5 and
    // every extension is 5 | (kind << 8), so the low byte is the class.
    expect(contention({ errcode: 5 })).toBe(true);
    expect(contention({ errcode: 261 })).toBe(true);
    expect(contention({ errno: 5 })).toBe(true);
    // The locked family: a table-level lock conflict — a holder has the lock
    // right now, the same semantics as busy.
    expect(contention({ code: "SQLITE_LOCKED" })).toBe(true);
    expect(contention({ errcode: 6 })).toBe(true);
    expect(contention({ errno: 6 })).toBe(true);
    // The locked family's extensions mirror the busy family's: an extended
    // name reads as contention by its prefix, so it never short-circuits the
    // numeric check that would catch it.
    expect(contention({ code: "SQLITE_LOCKED_SHAREDCACHE" })).toBe(true);
    expect(contention({ code: "SQLITE_LOCKED_VTAB" })).toBe(true);
    // The node:sqlite shape end to end: generic name on code, the number on
    // errcode, the canonical message alongside.
    expect(
      contention({
        code: "ERR_SQLITE_ERROR",
        errcode: 5,
        message: "database is locked",
      }),
    ).toBe(true);
  });

  test("mechanism failures never read as contention", () => {
    expect(
      contention({ code: "SQLITE_IOERR", message: "disk I/O error" }),
    ).toBe(false);
    expect(
      contention({
        code: "SQLITE_CANTOPEN",
        message: "unable to open database file",
      }),
    ).toBe(false);
    expect(contention({ errcode: 14 })).toBe(false);
    expect(contention({ errno: 13 })).toBe(false);
    expect(
      contention({
        code: "ERR_SQLITE_ERROR",
        errcode: 14,
        message: "unable to open database file",
      }),
    ).toBe(false);
    expect(contention(new Error("boom"))).toBe(false);
    expect(contention(null)).toBe(false);
  });

  test("a codeless lock error is contention by its exact message alone", () => {
    // The Windows shape: the node:sqlite shim delivered neither code nor
    // errcode — a real busy arrived message-only and was misrouted to
    // fail-open. The exact canonical strings are the last-resort classifier;
    // SQLite's error text comes from its own string table and is identical
    // on every platform.
    expect(contention(new Error("database is locked"))).toBe(true);
    expect(contention({ message: "database is locked" })).toBe(true);
    expect(contention(new Error("database table is locked"))).toBe(true);
    // Never a substring, never a paraphrase: a message that merely contains
    // the phrase, or a different mechanism failure, still reads as a
    // mechanism failure and fails open.
    expect(contention({ message: "unable to open database file" })).toBe(false);
    expect(contention({ message: "database is locked (read-only)" })).toBe(
      false,
    );
    expect(contention({ message: "disk I/O error" })).toBe(false);
    expect(contention({ message: "DATABASE IS LOCKED" })).toBe(false);
  });

  test("a wrapped lock still reads as contention through the wrap", () => {
    // The open-path wraps name the statement and preserve the classifier
    // fields when they exist; a message-only lock carries no fields to
    // preserve, so the classifier reads the original through the cause the
    // wrap keeps. The wrap's own prefixed message is never the canonical
    // string — the walk through the cause is what keeps the lock a lock.
    const wrappedLock = new Error(
      "[capture seat gate] CREATE TABLE failed on /tmp/x: [SQLITE_ERROR] database is locked",
      { cause: new Error("database is locked") },
    );
    expect(contention(wrappedLock)).toBe(true);
    // A lock that carries its fields classifies on them even through the
    // prefixed message.
    const wrappedBusy = Object.assign(
      new Error(
        "[capture seat gate] CREATE INDEX failed on /tmp/x: [ERR_SQLITE_ERROR] database is locked",
      ),
      { errcode: 5 },
    );
    expect(contention(wrappedBusy)).toBe(true);
    // A wrapped mechanism failure still reads as a mechanism failure: the
    // walk through the cause classifies, it does not excuse.
    const wrappedMechanism = new Error(
      "[capture seat gate] cannot open /tmp/x: [SQLITE_IOERR] disk I/O error",
      { cause: new Error("disk I/O error") },
    );
    expect(contention(wrappedMechanism)).toBe(false);
  });
});

describe("the failed-open error shape", () => {
  test("the report carries constructor, classifier fields, own keys, message, and cause chain", () => {
    const described = describeGateError(
      Object.assign(new Error("database is locked"), { errcode: 5 }),
    );
    expect(described).toContain("ctor=Error");
    expect(described).toContain("errcode=5");
    expect(described).toContain("own-keys=");
    expect(described).toContain("database is locked");
    const chained = describeGateError(
      new Error("outer", { cause: new Error("inner") }),
    );
    expect(chained).toContain("cause[0]=Error");
    expect(chained).toContain("inner");
  });
});

describe("admission under a real lock", () => {
  test("a busy met at admission retries within the budget and defers — it never fails open", async () => {
    // Warm the schema the way an admission would, then release it.
    const warm = await admitCaptureSeat({
      seatKey: "global",
      limit: 1,
      ttlMs: 60_000,
      waitBudgetMs: 100,
    });
    if (warm.outcome !== "admitted") {
      throw new Error(`expected an admitted warm pass, got ${warm.outcome}`);
    }
    await releaseSeatClaim(warm);

    // A second connection holds the write lock (BEGIN IMMEDIATE, and the
    // gate's own connections run busy_timeout = 0) while the gate tries to
    // admit. The wait budget is shorter than the hold, so the retries run
    // out and the pass defers — on the lock family, not on a mechanism
    // failure.
    const holder = new DatabaseSync(gateDbPath());
    holder.exec("BEGIN IMMEDIATE");
    try {
      const outcome = await admitCaptureSeat({
        seatKey: "global",
        limit: 1,
        ttlMs: 60_000,
        waitBudgetMs: 150,
      });
      expect(outcome.outcome).toBe("deferred");
    } finally {
      holder.exec("COMMIT");
      holder.close();
    }
  });
});

describe("the open path's routing", () => {
  // The admission-under-lock test above WARMS the schema first, so its
  // admission never runs the post-open DDL. The bound these pin lives in the
  // COLD open: a fresh root's first CREATE TABLE/INDEX colliding with a
  // sibling writer — the exact path a shared fresh root gives every process
  // that opens the gate first. A lock met there retries within the budget
  // and defers (or recovers and admits); it never fails open. A mechanism
  // failure at the same open still fails open, named and wrapped: the
  // routing tells the two apart, and each arm is pinned here.

  test("a lock held over the cold open's schema init defers within the budget and never fails open", async () => {
    // The file exists but carries NO schema: the gate's first open in this
    // process runs its real CREATE TABLE into the held write lock.
    mkdirSync(join(root, "memory"), { recursive: true });
    const holder = new DatabaseSync(gateDbPath());
    holder.exec("BEGIN IMMEDIATE");
    try {
      const { result, timerSteps, waited } = await driveLock(() =>
        admitCaptureSeat({
          seatKey: "global",
          limit: 1,
          ttlMs: 60_000,
          waitBudgetMs: 150,
        }),
      );
      expect(result).toEqual({ value: { outcome: "deferred" } });
      expect(timerSteps).toBeGreaterThan(1);
      expect(waited).toBe(150);
    } finally {
      try {
        holder.exec("ROLLBACK");
      } catch {
        // Best-effort cleanup.
      }
      holder.close();
    }
  });

  test("a lock released inside the cold open's retry window admits on the retry", async () => {
    mkdirSync(join(root, "memory"), { recursive: true });
    const holder = new DatabaseSync(gateDbPath());
    holder.exec("BEGIN IMMEDIATE");
    try {
      const { result, timerSteps } = await driveLock(
        () =>
          admitCaptureSeat({
            seatKey: "global",
            limit: 1,
            ttlMs: 60_000,
            waitBudgetMs: 1_500,
          }),
        (step) => {
          if (step === 2) holder.exec("COMMIT");
        },
      );
      expect(timerSteps).toBe(2);
      expect(result).toMatchObject({ value: { outcome: "admitted" } });
      if ("value" in result && result.value.outcome === "admitted") {
        await releaseSeatClaim(result.value);
      }
    } finally {
      try {
        holder.exec("ROLLBACK");
      } catch {
        // Already committed during the retry.
      }
      holder.close();
    }
  });

  test("a mechanism failure at the cold open fails open, named and wrapped", async () => {
    // Garbage where the gate database must be: the first statement that reads
    // the header refuses with a non-lock error. The fail-open stays for this
    // arm — a transient lock retries, a mechanism failure does not.
    mkdirSync(join(root, "memory"), { recursive: true });
    writeFileSync(gateDbPath(), "this is not a database");
    const outcome = await admitCaptureSeat({
      seatKey: "global",
      limit: 1,
      ttlMs: 60_000,
      waitBudgetMs: 100,
    });
    expect(outcome.outcome).toBe("failed_open");
    if (outcome.outcome === "failed_open") {
      expect(contention(outcome.error)).toBe(false);
      // The failed-open error is the gate's named wrap, not a bare rethrow:
      // the wrap carries the failing statement's name and the preserved
      // fields to the failed-open line, so an open-time misroute says which
      // statement failed from the log.
      const message = String((outcome.error as Error).message);
      expect(message.startsWith("[capture seat gate]")).toBe(true);
    }
  });
});

describe("release under a real lock", () => {
  test("a release that meets a lock retries and releases the claim instead of stranding it", async () => {
    const warm = await admitCaptureSeat({
      seatKey: "global",
      limit: 1,
      ttlMs: 60_000,
      waitBudgetMs: 100,
    });
    if (warm.outcome !== "admitted") {
      throw new Error(`expected an admitted warm pass, got ${warm.outcome}`);
    }

    expect(readClaims().map((c) => c.claim_id)).toEqual([warm.claimId]);
    const holder = new DatabaseSync(gateDbPath());
    holder.exec("BEGIN IMMEDIATE");
    try {
      const { result, timerSteps } = await driveLock(
        () => releaseSeatClaim(warm),
        (step) => {
          if (step === 2) holder.exec("COMMIT");
        },
      );
      expect(timerSteps).toBe(2);
      expect(result).toEqual({ value: undefined });
      expect(readClaims()).toEqual([]);
    } finally {
      try {
        holder.exec("ROLLBACK");
      } catch {
        // Already committed during the retry.
      }
      holder.close();
    }
  });

  for (const end of ["unlock", "close", "reopen", "error", "expiry"] as const) {
    test(`a busy release returns before background cleanup ends at ${end}`, async () => {
      const request = {
        seatKey: "global",
        limit: 1,
        ttlMs: 65_000,
        waitBudgetMs: 0,
      };
      // Start the virtual clock before admission so even the stored expiry
      // is independent of how long the runner takes to reach release.
      const { result } = await driveLock(async () => {
        const warm = await admitCaptureSeat(request);
        if (warm.outcome !== "admitted") throw new Error(warm.outcome);
        const holder = new DatabaseSync(gateDbPath());
        const warn = spyOn(console, "warn").mockImplementation(() => {});
        try {
          holder.exec("BEGIN IMMEDIATE");
          const start = Date.now();
          const timers = spyOn(globalThis, "setTimeout");
          try {
            await releaseSeatClaim(warm);
            expect(Date.now() - start).toBe(500);
            expect(readClaims().map((c) => c.claim_id)).toEqual([warm.claimId]);
            // Keep the writer through another retry. Only the background
            // timer should remain, and it must allow the process to exit.
            vi.advanceTimersToNextTimer();
            expect(vi.getTimerCount()).toBe(1);
            const timer = timers.mock.results.at(-1)?.value as ReturnType<
              typeof setTimeout
            >;
            expect(timer.hasRef()).toBe(false);
          } finally {
            timers.mockRestore();
          }
          if (end === "expiry") vi.advanceTimersByTime(request.ttlMs);
          holder.exec("COMMIT");
          if (end === "error") holder.exec("DROP TABLE capture_claims");
          holder.close();
          if (end === "close" || end === "reopen") {
            closeAllGateDatabases();
            if (end === "close")
              rmSync(join(root, "memory"), { recursive: true });
            else
              expect((await admitCaptureSeat(request)).outcome).toBe(
                "deferred",
              );
          }
          if (end === "unlock") {
            // Let a real waiter compete against the delayed release using
            // the default virtual budget, without skipping ahead to cleanup.
            const next = await admitCaptureSeat({
              ...request,
              waitBudgetMs: 30_000,
            });
            if (next.outcome !== "admitted") throw new Error(next.outcome);
            expect(readClaims().map((c) => c.claim_id)).toEqual([next.claimId]);
            await releaseSeatClaim(next);
          } else {
            vi.advanceTimersToNextTimer();
          }
          expect(vi.getTimerCount()).toBe(0);
          if (end === "close")
            expect(existsSync(join(root, "memory"))).toBe(false);
          if (end === "expiry" || end === "reopen")
            expect(readClaims()).toHaveLength(1);
          if (end === "error")
            expect(String(warn.mock.calls[1]?.[0])).toContain("release failed");
          expect(warn.mock.calls).toHaveLength(end === "error" ? 2 : 1);
          expect(String(warn.mock.calls[0]?.[0])).toContain("release delayed");
        } finally {
          warn.mockRestore();
          if (holder.isOpen) holder.close();
        }
      });
      expect(result).toEqual({ value: undefined });
    });
  }

  test("an abandoned claim blocks admission until expiry", async () => {
    const warm = await admitCaptureSeat({
      seatKey: "global",
      limit: 1,
      ttlMs: 60_000,
      waitBudgetMs: 100,
    });
    expect(warm.outcome).toBe("admitted");
    // A stranded claim must block right up to expiry, then yield on the
    // first eligible attempt. No real-time polling or scheduler margin.
    const [stranded] = readClaims();
    const expires = Number(stranded.expires_at);
    const request = {
      seatKey: "global",
      limit: 1,
      ttlMs: 60_000,
      waitBudgetMs: 0,
    };
    const clock = spyOn(Date, "now").mockReturnValue(expires - 1);
    try {
      expect(await admitCaptureSeat(request)).toEqual({ outcome: "deferred" });
      clock.mockReturnValue(expires);
      const next = await admitCaptureSeat(request);
      expect(next.outcome).toBe("admitted");
      if (next.outcome === "admitted") await releaseSeatClaim(next);
      expect(readClaims()).toEqual([]);
    } finally {
      clock.mockRestore();
    }
  });
});
