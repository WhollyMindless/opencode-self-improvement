// The lock contract: one writer per store across processes and across async
// tasks inside one process; a dead holder is released by the kernel rather than
// by age; waiting past the timeout fails closed by default and proceeds only by
// explicit opt-in; and the lock itself is never created or deleted per
// acquisition, which is the property the lock file could not keep on Windows.
import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { driveLock } from "../helpers/drive-lock.ts";
import { appendLog } from "../../src/core/logfmt/publish.ts";
import {
  closeAllLockDatabases,
  heldLockDatabases,
  isLockContention,
  lockDatabaseFor,
  withStoreBatch,
  withStoreLock,
} from "../../src/store/lock.ts";
import { childHolder } from "../helpers/hold-cross-process.ts";
import { lockArtifacts } from "../helpers/lock-identity.ts";
import { removeStore } from "../helpers/remove-store.ts";

const roots: string[] = [];
function tmp(): string {
  const root = mkdtempSync(join(tmpdir(), "osi-lock-"));
  roots.push(root);
  return root;
}
afterEach(() => {
  // Every connection is closed before its directory goes away. A live handle
  // under a removed store is not fatal on macOS, but it is on Windows, and the
  // suite must fail the same way on both.
  closeAllLockDatabases();
  for (const r of roots.splice(0)) {
    removeStore(r);
  }
});

// Run the check in a sibling task. Nesting it in the section would inherit
// its lock through AsyncLocalStorage and bypass the queue under test.
type Check = (release: () => void) => Promise<void>;
async function whileHeld(
  acquire: (section: () => Promise<void>) => Promise<void>,
  check: Check,
): Promise<void> {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const holding = acquire(() => {
    entered.resolve();
    return release.promise;
  });
  try {
    // Opening the database precedes BEGIN IMMEDIATE. Only callback entry
    // proves acquisition. Surface acquisition failures without waiting for it.
    await Promise.race([
      entered.promise,
      holding.then(() => {
        throw new Error("holder finished without entering its section");
      }),
    ]);
    await check(release.resolve);
  } finally {
    release.resolve();
    await holding;
  }
}

function whileFileHeld(file: string, check: Check): Promise<void> {
  return whileHeld((section) => withStoreLock(file, section), check);
}

// A zero budget still tries BEGIN IMMEDIATE once. Any contention fails the
// acquisition, however long the runner takes to schedule it.
async function expectAvailable(file: string): Promise<void> {
  expect(await withStoreLock(file, async () => "ran", { timeoutMs: 0 })).toBe(
    "ran",
  );
}

async function expectBusy(file: string): Promise<void> {
  await expect(
    withStoreLock(file, async () => "ran", { timeoutMs: 0 }),
  ).rejects.toThrow(/busy/);
}

// Bypass the local queue and cached connection to check the transaction itself.
function expectDatabaseBusy(file: string): void {
  const probe = new DatabaseSync(lockDatabaseFor(file));
  try {
    probe.exec("PRAGMA busy_timeout = 0");
    try {
      probe.exec("BEGIN IMMEDIATE");
    } catch (err) {
      if (isLockContention(err)) return;
      throw err;
    }
    throw new Error("second writer entered without holding the SQLite lock");
  } finally {
    probe.close();
  }
}

describe("withStoreLock", () => {
  test("sections never overlap, even when they are concurrent tasks", async () => {
    const file = join(tmp(), "a.logfmt");
    const order: string[] = [];
    await whileFileHeld(file, async (release) => {
      const writers = Promise.allSettled(
        [1, 2, 3, 4].map((id) =>
          withStoreLock(file, async () => {
            order.push(`enter ${id}`);
            await appendLog(file, `ts=t${id} writer=${id}`);
            order.push(`leave ${id}`);
          }),
        ),
      );
      let outcomes: PromiseSettledResult<void>[];
      try {
        // A probe at the back of the queue gives every writer a chance to
        // enter while the first section still holds the lock.
        await expectBusy(file);
        expect(order).toEqual([]);
      } finally {
        release();
        outcomes = await writers;
      }
      for (const writer of outcomes) {
        if (writer.status === "rejected") throw writer.reason;
      }
    });
    expect(order).toEqual(
      [1, 2, 3, 4].flatMap((id) => [`enter ${id}`, `leave ${id}`]),
    );
  });

  test("a failing section releases the lock", async () => {
    const file = join(tmp(), "a.logfmt");
    await expect(
      withStoreLock(file, async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    await expectAvailable(file);
  });

  test("files in different stores are not contended", async () => {
    const [a, b] = [join(tmp(), "a.logfmt"), join(tmp(), "b.logfmt")];
    await whileFileHeld(a, () => expectAvailable(b));
  });

  test("a batch lock does not exclude the store's own writers", async () => {
    // memory_update and memory_merge_review hold a named batch lock across a
    // whole read-gate-supersede sequence and take file locks inside it. If the
    // batch ever shared a database with a file lock, every other session would
    // wait out the gate — so the batch's database must be its own.
    const root = tmp();
    const file = join(root, "a.logfmt");
    await whileHeld(
      (section) => withStoreBatch(root, "update-order", section),
      () => expectAvailable(file),
    );
  });

  test("two files in one store do not take turns; one file does", async () => {
    // The lock is per FILE. A per-directory lock was tried first and lost
    // writes: `handoverRename` waits up to 2 s inside its section for a Windows
    // reader to let go of the destination, and a store-wide queue means a
    // blocked rename on one file stops every other writer in the store.
    const root = tmp();
    const [a, b] = [join(root, "a.logfmt"), join(root, "b.logfmt")];
    await whileFileHeld(a, async () => {
      await expectAvailable(b);
      await expectBusy(a);
    });
    await expectAvailable(a);
  });

  test("a holder killed with SIGKILL releases the lock at once", async () => {
    // This replaces the age-based takeover the lock file needed. There is no
    // stale window to wait out and nothing to steal: the kernel drops the lock
    // when the holder's handles close, so the next writer gets it immediately.
    const file = join(tmp(), "a.logfmt");
    const holder = await childHolder(file);
    holder.crash();
    await holder.proc.exited;
    await expectAvailable(file);
  });

  test("a fresh holder is not stale: waiting past the timeout fails closed", async () => {
    const file = join(tmp(), "a.logfmt");
    await whileFileHeld(file, async () => {
      const events: string[] = [];
      await expect(
        withStoreLock(file, async () => "nope", {
          timeoutMs: 60,
          onTimeout: "fail",
          onEvent: (e) => events.push(e),
        }),
      ).rejects.toThrow(/busy/);
      expect(events).toEqual(["timeout"]);
    });
  });

  test("an explicit proceed opt-in runs the write unlocked and reports it", async () => {
    const file = join(tmp(), "a.logfmt");
    await whileFileHeld(file, async () => {
      const events: string[] = [];
      const outcome = await withStoreLock(file, async () => "written", {
        timeoutMs: 40,
        onTimeout: "proceed",
        onEvent: (e) => events.push(e),
      });
      expect(outcome).toBe("written");
      expect(events).toEqual(["timeout"]);
    });
  });

  test("the default policy fails closed on contention: no opts never proceeds unlocked", async () => {
    const file = join(tmp(), "a.logfmt");
    await whileFileHeld(file, async () => {
      const events: string[] = [];
      let ran = false;
      await expect(
        withStoreLock(
          file,
          async () => {
            ran = true;
            return "nope";
          },
          { timeoutMs: 40, onEvent: (e) => events.push(e) },
        ),
      ).rejects.toThrow(/busy/);
      expect(ran).toBe(false);
      expect(events).toEqual(["timeout"]);
    });
  });

  test("the default policy fails closed when the queue hand-off times out", async () => {
    const file = join(tmp(), "a.logfmt");
    // B queues behind A, then C times out behind B. C must fail closed while
    // A holds the lock, and B must still get its turn when A releases it.
    await whileFileHeld(file, async (release) => {
      const b = withStoreLock(file, async () => "b");
      // Handle early rejection while C waits. The await in finally reports it.
      void b.catch(() => {});
      try {
        const events: string[] = [];
        let ran = false;
        await expect(
          withStoreLock(
            file,
            async () => {
              ran = true;
              return "c";
            },
            { timeoutMs: 40, onEvent: (e) => events.push(e) },
          ),
        ).rejects.toThrow(/busy/);
        expect(ran).toBe(false);
        expect(events).toEqual(["timeout"]);
      } finally {
        release();
        await b;
      }
    });
  });

  test("the default policy fails closed against another process's lock", async () => {
    // The DIRECT cross-process path is the point: no in-process queue, so the
    // give-up happens in the SQLite wait loop, not the hand-off. Reverting this
    // site to an explicit-fail check (`opts.onTimeout === "fail"`) runs THIS
    // write unlocked.
    const file = join(tmp(), "a.logfmt");
    const holder = await childHolder(file);
    const events: string[] = [];
    let ran = false;
    try {
      await expect(
        withStoreLock(
          file,
          async () => {
            ran = true;
            return "nope";
          },
          { timeoutMs: 40, onEvent: (e) => events.push(e) },
        ),
      ).rejects.toThrow(/busy/);
      expect(ran).toBe(false);
      expect(events).toEqual(["timeout"]);
    } finally {
      await holder.release();
    }
  });

  test("an acquisition creates nothing and deletes nothing in the store", async () => {
    // The property, stated as an assertion. The lock file protocol created
    // a name and then asked the filesystem to remove it, and on Windows that
    // removal could be refused while a third-party handle was open — leaving an
    // entry that meant "held" with nobody holding it. The lock transaction
    // dirties no page, so a rollback-mode database never even journals: a
    // normal acquisition performs no create and no unlink at all.
    const root = tmp();
    const file = join(root, "a.logfmt");
    await withStoreLock(file, async () => appendLog(file, "ts=warm writer=p"));
    const before = readdirSync(root).sort();
    // The inodes, not just the names: a lock deleted and recreated on every
    // acquisition leaves the same listing, and that is exactly the behaviour
    // Windows refuses to perform.
    const artifacts = lockArtifacts(file);
    for (let i = 0; i < 25; i++) {
      await withStoreLock(file, async () => appendLog(file, `ts=t${i} w=p`));
    }
    expect(readdirSync(root).sort()).toEqual(before);
    expect(lockArtifacts(file)).toBe(artifacts);
  });

  test.skipIf(process.platform === "win32")(
    "a store rebuilt under a cached handle is reopened, not failed",
    async () => {
      // POSIX allows a directory to be deleted while a cached connection still
      // points into it; SQLite then answers the next write with SQLITE_IOERR and
      // the module reopens once rather than failing the write. Windows refuses
      // the delete outright — that boundary is `removeStore` and the README —
      // so this repair is only reachable here.
      const file = join(tmp(), "a.logfmt");
      await withStoreLock(file, async () => 1);
      const root = dirname(file);
      rmSync(root, { recursive: true, force: true });
      mkdirSync(root, { recursive: true });
      expect(await withStoreLock(file, async () => "second")).toBe("second");
    },
  );

  test("exit cleanup releases idle handles and leaves a held one alone", async () => {
    // A cached connection is an open file, and Windows will not delete a
    // directory that contains one. Deleting a store is supported — the README
    // tells a user to reset their memories that way, and every fixture tears
    // its store down that way — so `closeAllLockDatabases` is the seam that
    // says "this process is done with stores". It must drop idle connections
    // (otherwise the delete is still EBUSY) and must NOT drop one inside a
    // section (that would hand the lock to another writer mid-transaction).
    const file = join(tmp(), "a.logfmt");
    const other = join(tmp(), "a.logfmt");
    const db = lockDatabaseFor(file);
    const otherDb = lockDatabaseFor(other);

    expect(process.listeners("exit")).toContain(closeAllLockDatabases);
    await withStoreLock(file, async () => 1);
    expect(heldLockDatabases().includes(db)).toBe(true); // the speed win: kept

    await whileFileHeld(other, async () => {
      closeAllLockDatabases();
      expect(heldLockDatabases().includes(db)).toBe(false);
      expect(heldLockDatabases().includes(otherDb)).toBe(true);
    });
    closeAllLockDatabases();
    expect(heldLockDatabases().includes(otherDb)).toBe(false);
  });

  test("a second process waits for the first to finish publishing", async () => {
    const file = join(tmp(), "shared.logfmt");
    // The child reports from inside its section, after its append.
    const holder = await childHolder(file, "ts=first writer=child");
    let releasing = false;
    let writer: Promise<void> | undefined;
    let released: ReturnType<typeof holder.release>;
    try {
      // The first probe contends with the child. The next queues behind
      // the waiting parent and checks that the local queue stays occupied.
      await expectBusy(file);
      writer = withStoreLock(file, async () => {
        expect(releasing).toBe(true);
        // Once the child is gone only the parent can own the transaction.
        await holder.proc.exited;
        expectDatabaseBusy(file);
        await appendLog(file, "ts=second writer=parent");
      });
      // Keep an early failure from starting teardown before the child exits.
      // The original promise is still awaited below.
      void writer.catch(() => {});
      await expectBusy(file);
      expect(readFileSync(file, "utf8").trim()).toBe("ts=first writer=child");
    } finally {
      releasing = true;
      released = holder.release();
      // Drain both before teardown, even when an earlier assertion failed.
      await Promise.allSettled([released, writer]);
    }
    const exit = await released;
    await writer;
    expect(exit.err).toBe("");
    // On Windows the release signal can terminate the child directly.
    if (process.platform === "win32" && exit.code !== 0) {
      expect(holder.proc.signalCode).toBe("SIGTERM");
    } else {
      expect(exit.code).toBe(0);
    }
    expect(readFileSync(file, "utf8").trim().split("\n")).toEqual([
      "ts=first writer=child",
      "ts=second writer=parent",
    ]);
  });
});

describe("re-entrancy", () => {
  test("a section nested in one this chain holds joins it", async () => {
    // memory_update and memory_merge_review hold a batch lock and then call
    // markSuperseded, which locks a day file. If that nested call queued behind
    // the FIFO the outer section owns, every update would wait its full timeout
    // and then refuse. SQLite refuses a second BEGIN on one connection outright,
    // so joining the outer transaction is the only correct outcome.
    const root = tmp();
    const [a, b] = [join(root, "a.logfmt"), join(root, "b.logfmt")];
    const outcome = await withStoreLock(a, async () => {
      const inner = await withStoreLock(b, async () => "inner");
      return `outer/${inner}`;
    });
    expect(outcome).toBe("outer/inner");
  });

  test("a sibling task does NOT inherit a lock another task holds", async () => {
    // MUST-GO-RED. Held state has to be scoped to the call chain. A module-level
    // set keyed by lock is process-wide, so this sibling reads "already held",
    // skips the lock, and writes while the holder is mid-read-modify-write —
    // silent data loss, and the exact failure the lock exists to prevent.
    // Measured: the first cut of the SQLite backend did this, and the
    // supersede-under-contention test resolved instead of refusing.
    const file = join(tmp(), "a.logfmt");
    await whileFileHeld(file, async () => {
      let siblingRan = false;
      await expect(
        withStoreLock(
          file,
          async () => {
            siblingRan = true;
          },
          { timeoutMs: 40 },
        ),
      ).rejects.toThrow(/busy/);
      expect(siblingRan).toBe(false);
    });
  });
});

describe("broken lock database", () => {
  test("a lock database that cannot be opened fails fast and never runs the writer", async () => {
    // MUST-GO-RED for "every error is contention". A directory sitting where the
    // lock database belongs is not someone else holding the lock, so it must
    // surface its own cause at once. Treating it as busy would wait the whole
    // budget and then either report a misleading "busy" or, under the proceed
    // opt-in, write with no lock anywhere.
    const root = tmp();
    const file = join(root, "a.logfmt");
    mkdirSync(lockDatabaseFor(file));
    let ran = false;
    const { result, timerSteps } = await driveLock(() =>
      withStoreLock(
        file,
        async () => {
          ran = true;
        },
        { timeoutMs: 5000, onTimeout: "proceed" },
      ),
    );
    expect(ran).toBe(false);
    expect(timerSteps).toBe(0);
    if (!("error" in result))
      throw new Error("expected a failed database open");
    const message = result.error;
    expect(message).toMatch(/cannot open|CANTOPEN|IOERR|directory/i);
    expect(message).not.toMatch(/busy/);
  });

  test("a corrupt lock database surfaces the corruption, not a busy refusal", async () => {
    const root = tmp();
    const file = join(root, "a.logfmt");
    writeFileSync(lockDatabaseFor(file), "this is not a sqlite database file");
    let ran = false;
    let message = "";
    try {
      await withStoreLock(
        file,
        async () => {
          ran = true;
        },
        { timeoutMs: 2000 },
      );
    } catch (e) {
      message = String((e as Error).message ?? e);
    }
    expect(ran).toBe(false);
    expect(message).toMatch(/not a database|corrupt/i);
    expect(message).not.toMatch(/busy/);
  });

  test("cold WAL contention emits one timeout per acquisition even across a backward wall-clock step", async () => {
    const { Database } = await import("bun:sqlite");
    const file = join(tmp(), "journal.logfmt");
    const db = new Database(lockDatabaseFor(file));
    const wall = Date.now;
    const events: string[] = [];
    let runs = 0;
    const write = async () => ++runs;
    const opts = {
      timeoutMs: 50,
      onEvent: (event: string) => events.push(event),
    };
    try {
      db.run("PRAGMA journal_mode = WAL");
      db.run("BEGIN IMMEDIATE");
      const refused = await driveLock(
        () => withStoreLock(file, write, opts),
        () => {
          Date.now = () => wall() - 3000;
        },
      );
      expect(refused.timerSteps).toBeGreaterThan(0);
      expect(refused.result).toEqual({ error: expect.stringMatching(/busy/) });
      expect(Date.now()).toBeLessThan(wall() - 2000);
      Date.now = wall;
      expect(refused.waited).toBe(opts.timeoutMs);
      expect(runs).toBe(0);
      const allowed = await driveLock(() =>
        withStoreLock(file, write, { ...opts, onTimeout: "proceed" }),
      );
      expect(allowed.result).toEqual({ value: 1 });
      expect(allowed.waited).toBe(opts.timeoutMs);
      expect(events).toEqual(["timeout", "timeout"]);
    } finally {
      Date.now = wall;
      db.close();
    }
    expect(await withStoreLock(file, write, opts)).toBe(2);
    expect(events).toHaveLength(2);
  });

  test("a lock database is rollback mode, and a legacy WAL one is converted", async () => {
    // The lock transaction dirties no page, so rollback mode never journals:
    // one file per lock. WAL would add -wal and -shm beside every lock for the
    // life of the connection and buy nothing. A database left in WAL by an
    // older release must be converted on the next open — and the conversion
    // checkpoints and removes the sidecars.
    const file = join(tmp(), "a.logfmt");
    const { Database } = await import("bun:sqlite");
    const dbPath = lockDatabaseFor(file);
    // Create the lock database the way an older release did: WAL first.
    const legacy = new Database(dbPath);
    legacy.run("PRAGMA journal_mode = WAL");
    legacy.run("CREATE TABLE legacy(x)");
    legacy.close();
    await withStoreLock(file, async () => 1);
    const probe = new Database(dbPath);
    try {
      const mode = probe.query("PRAGMA journal_mode").get() as {
        journal_mode?: string;
      } | null;
      expect(String(mode?.journal_mode).toLowerCase()).toBe("delete");
    } finally {
      probe.close();
    }
    expect(
      readdirSync(dirname(dbPath)).filter((n) =>
        n.startsWith(".store-lock.a.logfmt.sqlite"),
      ),
    ).toEqual([".store-lock.a.logfmt.sqlite"]);
  });

  test.skipIf(process.platform === "win32")(
    "the lock artifact is owner-only",
    async () => {
      // Same platform boundary as the `private store modes` suite: chmod on
      // Windows only toggles the read-only bit, so 0600 cannot be expressed and
      // stat reports 0666. Privacy there is the directory's ACL, which the
      // plugin does not change (README).
      const file = join(tmp(), "a.logfmt");
      await withStoreLock(file, async () => 1);
      const db = lockDatabaseFor(file);
      for (const suffix of ["", "-wal", "-shm"]) {
        const path = db + suffix;
        if (!existsSync(path)) continue;
        expect(statSync(path).mode & 0o777).toBe(0o600);
      }
    },
  );
});

describe("crash recovery", () => {
  test("only the busy family is contention — the extended codes Bun reports", async () => {
    // MUST-GO-RED, deterministic. Bun puts the EXTENDED SQLite number on errno
    // (261 for BUSY_RECOVERY, not 5) and the extended NAME on code, so a check
    // written against plain SQLITE_BUSY classifies the post-crash wait as a
    // fatal error. The integration test below can only catch that by scheduling
    // luck; this one catches it every time.
    const busy = (code: string, errno: number) =>
      Object.assign(new Error("database is locked"), { code, errno });
    // Waited for.
    expect(isLockContention(busy("SQLITE_BUSY", 5))).toBe(true);
    expect(isLockContention(busy("SQLITE_BUSY_RECOVERY", 261))).toBe(true);
    expect(isLockContention(busy("SQLITE_BUSY_SNAPSHOT", 517))).toBe(true);
    expect(isLockContention(busy("SQLITE_BUSY_TIMEOUT", 773))).toBe(true);
    // Code missing, class still readable from the low byte.
    expect(isLockContention({ errno: 261 })).toBe(true);
    // Thrown: nothing to wait for, and waiting would end in a refusal anyway.
    expect(isLockContention(busy("SQLITE_CANTOPEN", 14))).toBe(false);
    expect(isLockContention(busy("SQLITE_NOTADB", 26))).toBe(false);
    expect(isLockContention(busy("SQLITE_IOERR", 10))).toBe(false);
    expect(isLockContention(busy("SQLITE_READONLY", 8))).toBe(false);
    expect(isLockContention(new Error("boom"))).toBe(false);
  });

  test("the first writers after a killed holder wait out recovery instead of failing", async () => {
    // MUST-GO-RED for the busy predicate. SQLite answers a connection that
    // arrives while another is recovering the write-ahead log with the EXTENDED
    // code SQLITE_BUSY_RECOVERY, and Bun reports it as errno 261 with the name
    // on `code`. Matching only plain SQLITE_BUSY turned the one situation this
    // lock is built to survive — a holder that died — into a fatal
    // "store lock unavailable: database is locked". Measured: this is exactly
    // how test/host/scenarios-consistency.test.ts failed before the fix.
    const root = tmp();
    const file = join(root, "crash.logfmt");
    writeFileSync(file, "ts=seed writer=seed\n");
    const holder = await childHolder(file, "ts=crashed writer=child");
    holder.crash();
    await holder.proc.exited;
    // Two openers at once: one performs the recovery, the other is refused with
    // a busy-family code and must retry. Both must succeed.
    const results = await Promise.allSettled([
      withStoreLock(file, async () => appendLog(file, "ts=w1 writer=a"), {
        timeoutMs: 5000,
      }),
      withStoreLock(file, async () => appendLog(file, "ts=w2 writer=b"), {
        timeoutMs: 5000,
      }),
    ]);
    for (const r of results) {
      if (r.status === "rejected") {
        throw new Error(
          `a writer after a crash was refused: ${(r.reason as Error).message}`,
        );
      }
    }
    // Four lines: the seed, the killed holder's own append, and the two writers
    // that had to wait out recovery. The holder's append survives because the
    // data file is handed over by rename, not by the lock — the lock decides
    // WHO may rewrite, not whether a completed write is durable.
    const lines = readFileSync(file, "utf8").trim().split("\n");
    expect(lines).toHaveLength(4);
    expect(lines.some((l) => l.includes("writer=child"))).toBe(true);
  });
});

describe("deadline races", () => {
  test("contention only ever surfaces the busy refusal, never a raw store error", async () => {
    // Regression (re-anchored for the SQLite backend): the give-up path
    // must report the policy's outcome, not an error left over from an earlier
    // attempt. A live competing holder is driven here for real, across the
    // deadline, repeatedly.
    const root = tmp();
    const file = join(root, "release-race.logfmt");
    writeFileSync(file, "");
    const messages: string[] = [];
    for (let i = 0; i < 12; i++) {
      const holder = await childHolder(file, `ts=race${i} writer=child`);
      try {
        await withStoreLock(file, async () => "ok", { timeoutMs: 30 });
      } catch (e) {
        messages.push(String((e as Error).message ?? e));
      } finally {
        await holder.release();
      }
    }
    expect(messages.length).toBeGreaterThan(0); // contention really did happen
    for (const m of messages) expect(m).toMatch(/busy/);
  });
});

describe.skipIf(process.platform !== "win32")(
  "broken store directory (Windows ACL)",
  () => {
    test("fails fast with the real error and never runs the writer", async () => {
      // A directory we cannot create files in is NOT a contention case: there is
      // no holder to wait for, so the failure must surface without retries or
      // an unlocked write. Emit starts too: an outer timeout can kill the worker
      // before a phase finishes. Log phase names/durations only, never usernames
      // or temp paths.
      const startPhase = (phase: string) => {
        console.info(
          `[acl-fixture] ${JSON.stringify({ phase, event: "start" })}`,
        );
        const started = performance.now();
        return (exitCode?: number) =>
          console.info(
            `[acl-fixture] ${JSON.stringify({
              phase,
              event: "end",
              elapsedMs: Math.round(performance.now() - started),
              exitCode: exitCode ?? null,
            })}`,
          );
      };
      const measure = <T>(phase: string, fn: () => T): T => {
        const end = startPhase(phase);
        let exitCode: number | undefined;
        try {
          const result = fn();
          if (
            result &&
            typeof result === "object" &&
            "exitCode" in result &&
            typeof result.exitCode === "number"
          ) {
            exitCode = result.exitCode;
          }
          return result;
        } finally {
          end(exitCode);
        }
      };
      const store = measure("setup", () => {
        const dir = tmp();
        const path = join(dir, "memory");
        mkdirSync(path);
        return path;
      });
      const file = join(store, "a.logfmt");
      const me =
        measure("identity", () => Bun.spawnSync(["whoami"], { stdout: "pipe" }))
          .stdout?.toString()
          .trim() ?? "";
      const icacls = (args: string[]) =>
        Bun.spawnSync(["icacls", store, ...args], {
          stdout: "pipe",
          stderr: "pipe",
        });
      const deny = measure("acl-deny", () => icacls(["/deny", `${me}:(WD)`]));
      if (deny.exitCode !== 0) {
        console.info(
          '[acl-fixture] {"event":"not-exercised","reason":"acl-deny-failed"}',
        );
        return;
      }
      try {
        let denied = false;
        try {
          measure("deny-probe", () =>
            writeFileSync(join(store, "probe.txt"), "x"),
          );
        } catch {
          denied = true;
        }
        if (!denied) {
          console.info(
            '[acl-fixture] {"event":"not-exercised","reason":"denial-not-effective"}',
          );
          return;
        }
        let ran = false;
        const endLock = startPhase("lock");
        const { result, timerSteps } = await driveLock(() =>
          withStoreLock(
            file,
            async () => {
              ran = true;
              await Bun.write(file, "x");
            },
            { timeoutMs: 5000 },
          ),
        ).finally(endLock);
        expect(ran).toBe(false);
        expect(timerSteps).toBe(0);
        if (!("error" in result)) throw new Error("expected a denied open");
        const message = result.error;
        // SQLite flattens a refused open to its own code, so the assertion names
        // both the flattening and the errno it replaced. The path is in the
        // message either way: see lockDatabase.
        expect(message).toMatch(
          /CANTOPEN|IOERR|EPERM|EACCES|permission|unable to open/i,
        );
      } finally {
        measure("acl-restore", () => icacls(["/remove:d", me]));
      }
      // The outer budget includes whoami and ACL setup/cleanup subprocesses on
      // shared Windows runners. The denied open must schedule no retries.
    }, 30_000);
  },
);
