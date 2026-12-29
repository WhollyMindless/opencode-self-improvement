// The seat gate, in one process: the constant key (model-independent, one
// seat per install), the legitimate hold, the deferred pass's preserved
// window, the seat keying (different model refs share the one seat), the
// fail-open path, the knob's parse, the
// suspension interaction, and the idle/compaction serialization consequence.
// The cross-process bound itself is pinned in seat-gate-cross-process.test.ts;
// everything here runs the REAL admission path (configureAutoCapture) against
// a fake seat with a deterministic park seam — no sleep-based races.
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
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setImmediate as nextTurn } from "node:timers/promises";
import {
  captureCursor,
  resetCaptureCursors,
} from "../../src/capture/policy.ts";
import * as gate from "../../src/capture/seat-gate.ts";
import {
  admitCaptureSeat,
  closeAllGateDatabases,
  GLOBAL_SEAT_KEY,
  heldGateDatabases,
  releaseSeatClaim,
  seatGateDbExists,
} from "../../src/capture/seat-gate.ts";
import { modelRefTag } from "../../src/capture/session-model.ts";
import { evidenceDir } from "../../src/core/config/paths.ts";
import { parseLine } from "../../src/core/logfmt/format.ts";
import { SESSION_CAP } from "../../src/core/lru.ts";
import { peekTurn, resetState, session } from "../../src/core/state.ts";
import type { MemoryCaptureHost } from "../../src/host/capture.ts";
import { setRepoScope } from "../../src/identity/repokey.ts";
import { createSessionContext } from "../../src/identity/session-context.ts";
import {
  configureAutoCapture,
  resetCaptureCooldowns,
  resetCaptureRefusals,
  resetTurnCadenceState,
} from "../../src/runtime/capture.ts";
import { checkOptions } from "../../src/runtime/options.ts";
import { droppedEvidenceWrites } from "../../src/telemetry/record.ts";
import { removeStore, removeWhileBusy } from "../helpers/remove-store.ts";
import { waitFor } from "../helpers/wait-for.ts";

const TRANSCRIPT = [
  {
    role: "user" as const,
    text: "We finished the archive change. Remember that the nightly archive job keeps fourteen days of tarballs, and the batch importer respects the staging rate limit per key while wiring the importer tooling.",
  },
  {
    role: "assistant" as const,
    text: "The archive policy has been verified and the importer will respect the staging limit per key.",
  },
];

const WINDOW_TWO = [
  {
    role: "user" as const,
    text: "Second window: the deployment runbook now pins the canary bake time to forty minutes per cohort, and the rollback drill reads the same runbook.",
  },
  {
    role: "assistant" as const,
    text: "The runbook change is recorded; the canary bake time is pinned per cohort.",
  },
];

let root: string;
let dir: string;
let receipts: number;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "osi-seat-gate-"));
  process.env.OPENCODE_MEMORY_DIR = join(root, "memory");
  process.env.OPENCODE_COMMANDS_DIR = join(root, "commands");
  setRepoScope(null);
  resetState();
  resetCaptureCooldowns();
  resetCaptureCursors();
  resetCaptureRefusals();
  resetTurnCadenceState();
  dir = join(root, "project");
  mkdirSync(dir, { recursive: true });
  receipts = 0;
});

afterEach(() => {
  delete process.env.OPENCODE_MEMORY_DIR;
  delete process.env.OPENCODE_COMMANDS_DIR;
  removeStore(root);
});

// ---------------------------------------------------------------------------
// The fake seat: every generateText call logs a start/end bracket; an optional
// park promise holds every call in flight until the test releases it; an
// optional failOnce error makes exactly one call throw (the refusal seam).
// ---------------------------------------------------------------------------

interface SeatCall {
  sid: string;
  model: string;
  ts: number;
}

function fakeSeat() {
  const started = Promise.withResolvers<void>();
  const parked = Promise.withResolvers<void>();
  const starts: SeatCall[] = [];
  const ends: SeatCall[] = [];
  const queue: Array<{ sessionID: string }> = [];
  let wake: (() => void) | undefined;
  let closed = false;
  const seat = {
    started: started.promise,
    parked: parked.promise,
    starts,
    ends,
    reads: [] as string[],
    park: undefined as Promise<void> | undefined,
    failOnce: undefined as Error | undefined,
    transcript: [...TRANSCRIPT],
    pushEvent(sessionID: string) {
      queue.push({ sessionID });
      wake?.();
    },
    closeEvents() {
      closed = true;
      wake?.();
    },
  };
  const host: MemoryCaptureHost = {
    subscribedEvents: ["session.execution.succeeded"],
    async *turnEndEvents(signal: AbortSignal) {
      for (;;) {
        while (queue.length > 0) yield queue.shift()!;
        if (closed) return;
        await new Promise<void>((resolve) => {
          wake = resolve;
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
        wake = undefined;
      }
    },
    async readTranscript(sid) {
      seat.reads.push(sid);
      return seat.transcript;
    },
    async generateText(input) {
      const tag = modelRefTag(input.model);
      starts.push({ sid: input.sessionID, model: tag, ts: Date.now() });
      started.resolve();
      try {
        if (seat.failOnce) {
          const err = seat.failOnce;
          seat.failOnce = undefined;
          throw err;
        }
        if (seat.park) {
          parked.resolve();
          await seat.park;
        }
        input.signal.throwIfAborted();
        return "[]";
      } finally {
        ends.push({ sid: input.sessionID, model: tag, ts: Date.now() });
      }
    },
    defaultModel: () => null,
  };
  return { seat, host };
}

// A passthrough guard: the test asserts on what the pass did, so a guard that
// swallowed would hide a rethrow the compaction contract forbids.
function passthroughGuarded(
  _name: string,
  fn: () => Promise<void>,
): Promise<void> {
  return fn();
}

function arm(host: MemoryCaptureHost, options: Record<string, unknown>) {
  const identity = createSessionContext(
    {},
    { instanceDir: dir, liveRoot: dir },
  );
  return configureAutoCapture(host, checkOptions(options).options, {
    instanceDir: dir,
    gateContext: identity.gateContext,
    guarded: passthroughGuarded,
  });
}

/** Fire one turn-cadence pass; the receipt ids count across calls so every
 * receipt is fresh. Returns the pass promise (undefined only when the
 * cadence trigger is disabled). */
function fire(
  capture: ReturnType<typeof configureAutoCapture>,
  sid: string,
): Promise<void> | undefined {
  session(sid).sawEngagement = true;
  receipts += 1;
  return capture.onTurnCapture?.(sid, {
    sessionID: sid,
    messageID: `msg-${receipts}`,
    input: 3,
    read: 0,
    write: 0,
    output: 1,
  });
}

function evidenceFields(): Array<Record<string, unknown>> {
  // Advancing admission retries can cross UTC midnight in the fixture.
  const dir = evidenceDir();
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith(".logfmt"))
    .sort()
    .flatMap((name) => readFileSync(join(dir, name), "utf8").split("\n"))
    .filter(Boolean)
    .map((l) => parseLine(l))
    .filter((f): f is Record<string, unknown> => f !== null);
}

function evidenceOf(ev: string): Array<Record<string, unknown>> {
  return evidenceFields().filter((f) => f.ev === ev);
}

function gateDbPath(): string {
  return join(root, "memory", ".capture-gate.sqlite");
}

function readClaims(): Array<{
  claim_id: string;
  seat_key: string;
  holder_pid: number;
  acquired_at: number;
  expires_at: number;
}> {
  const db = new DatabaseSync(gateDbPath());
  try {
    return db
      .prepare(
        "SELECT claim_id, seat_key, holder_pid, acquired_at, expires_at FROM capture_claims",
      )
      .all() as Array<{
      claim_id: string;
      seat_key: string;
      holder_pid: number;
      acquired_at: number;
      expires_at: number;
    }>;
  } finally {
    db.close();
  }
}

function deferredPark(): { promise: Promise<void>; release: () => void } {
  let release!: () => void;
  const promise = new Promise<void>((r) => (release = r));
  return { promise, release };
}

describe("seat gate key", () => {
  test("the gate key is the constant install seat while the evidence model tag and refusal ref stay model-derived", async () => {
    // The gate key is a CONSTANT — one seat for the whole install — while
    // the model= tag on the evidence lines and the refusal entry's ref keep
    // their model derivation (modelRefTag). The claim row pins the constant;
    // the evidence lines and the refusal pin the model-derived strings; the
    // two vocabularies are deliberately different now.
    const { seat, host } = fakeSeat();
    const park = deferredPark();
    seat.park = park.promise;
    const capture = arm(host, {
      captureModel: "fake/seat",
      captureEveryNTurns: 1,
    });
    const pass = fire(capture, "ses-key");
    await waitFor(() => seat.starts.length === 1);

    // Consumer 1: the claim row's seat key, read while the pass holds — the
    // constant, and explicitly NOT the model ref.
    const claims = readClaims();
    expect(claims.length).toBe(1);
    expect(claims[0]?.seat_key).toBe(GLOBAL_SEAT_KEY);
    expect(claims[0]?.seat_key).not.toBe("fake/seat");
    expect(claims[0]?.holder_pid).toBe(process.pid);
    // The TTL bound: request timeout (default 60 s) + margin, and never
    // below the request timeout — a shorter TTL would expire a live holder.
    const ttlMs = claims[0].expires_at - claims[0].acquired_at;
    expect(ttlMs).toBeGreaterThan(60_000);
    expect(claims[0].expires_at).toBeGreaterThan(Date.now());

    park.release();
    await pass;

    // Consumer 2: the model= tag the evidence lines carry — still the
    // resolved model ref, untouched by the constant gate key.
    const startLine = evidenceOf("auto_capture_start")[0];
    const costLine = evidenceOf("capture_cost")[0];
    expect(String(startLine?.model)).toBe("fake/seat");
    expect(String(costLine?.model)).toBe("fake/seat");
    expect(String(startLine?.model)).not.toBe(claims[0]?.seat_key);

    // Consumer 3: the refusal entry's ref. A rate-limit refusal records the
    // ref through the same derivation; the suppression check compares it
    // against the resolved model's tag. If the formats differed, the entry
    // would be stale the moment it was written and the second pass would
    // reach the model instead of being suppressed.
    seat.failOnce = new Error("429 Too Many Requests: rate limit reached");
    await fire(capture, "ses-key");
    expect(seat.starts.length).toBe(2);
    await fire(capture, "ses-key");
    // Suppressed before the gate: no third model call, and no deferral line
    // (the suppression return sits upstream of the gate).
    expect(seat.starts.length).toBe(2);
    expect(
      evidenceOf("auto_capture_deferred").filter(
        (f) => String(f.session) === "ses-key",
      ).length,
    ).toBe(0);
    await capture.cleanup?.();
  });
});

describe("legitimate hold", () => {
  test("a pass can start waiting and reach the model on the same trigger", async () => {
    const { seat, host } = fakeSeat();
    const capture = arm(host, {
      captureModel: "fake/seat",
      captureEveryNTurns: 1,
      captureRequestTimeoutMs: 30_001,
    });
    const holder = await admitCaptureSeat({
      seatKey: GLOBAL_SEAT_KEY,
      limit: 1,
      ttlMs: 60_000,
      waitBudgetMs: 0,
    });
    if (holder.outcome !== "admitted") throw new Error("expected a free seat");

    const watchdog = seatWatchdog();
    // The model can start several I/O turns after admission. Observe the
    // gate decision itself while the original claim is still held.
    const admit = gate.admitCaptureSeat;
    let decided = false;
    const admission = spyOn(gate, "admitCaptureSeat").mockImplementation(
      (opts) =>
        admit(opts).finally(() => {
          decided = true;
        }),
    );
    vi.useFakeTimers({ now: Date.now() });
    try {
      const pass = fire(capture, "ses-waiter");
      try {
        await nextTurn();
        const wait = evidenceOf("auto_capture_deferred").find(
          (f) => f.session === "ses-waiter",
        );
        expect(String(wait?.wait_budget_ms)).toBe("15000");
        expect(wait?.wait_ms).toBe(wait?.wait_budget_ms);
        // Each tick covers the longest backoff. Yield between retries so
        // each claim observes the occupied seat before the next tick.
        const claims = readClaims();
        expect(claims).toHaveLength(1);
        for (let i = 0; i < 3; i++) {
          vi.advanceTimersByTime(250);
          await nextTurn();
          expect(decided).toBe(false);
          expect(readClaims()).toEqual(claims);
          expect(seat.starts).toHaveLength(0);
        }
      } finally {
        await releaseSeatClaim(holder.claimId);
        vi.advanceTimersByTime(250);
        await watchdog.wait("same trigger to finish after seat release", pass);
      }
      expect(decided).toBe(true);
      expect(admission).toHaveBeenCalledTimes(1);
    } finally {
      admission.mockRestore();
      vi.useRealTimers();
      await capture.cleanup?.();
    }

    expect(seat.starts.map((s) => s.sid)).toEqual(["ses-waiter"]);
    expect(
      evidenceFields()
        .filter((f) => f.sid === "ses-waiter")
        .map((f) => f.ev)
        .filter(
          (ev) => ev === "auto_capture_deferred" || ev === "auto_capture_start",
        ),
    ).toEqual(["auto_capture_deferred", "auto_capture_start"]);
  });

  test("a sibling defers at its own deadline while the holder keeps the seat", async () => {
    // The TTL rot guard: a legitimate holder may hold for the whole request
    // deadline, so the claim must outlive it. Timeout 2000 ms here: the
    // holder parks past the sibling's entire wait budget, so the sibling
    // must defer, never admit, and the seat must be free again the moment
    // the holder releases.
    const { seat, host } = fakeSeat();
    const park = deferredPark();
    seat.park = park.promise;
    const capture = arm(host, {
      captureModel: "fake/seat",
      captureEveryNTurns: 1,
      captureRequestTimeoutMs: 2000,
    });

    vi.useFakeTimers({ now: new Date(2026, 0, 1, 12) });
    try {
      const holder = fire(capture, "ses-holder");
      try {
        await Promise.race([seat.started, holder]);
        expect(seat.starts.map((s) => s.sid)).toEqual(["ses-holder"]);

        // The case above pins wait-start ordering. Here the sibling must spend
        // its own budget (half the request timeout) while the holder stays put.
        const claims = readClaims();
        expect(claims).toHaveLength(1);
        let finished = false;
        const sibling = fire(capture, "ses-sibling")?.then(() => {
          finished = true;
        });
        await nextTurn();
        const deferred = evidenceOf("auto_capture_deferred").find(
          (f) => String(f.session) === "ses-sibling",
        );
        expect(deferred).toBeDefined();
        expect(String(deferred?.model)).toBe("fake/seat");
        expect(String(deferred?.wait_budget_ms)).toBe("1000");
        expect(deferred?.wait_ms).toBe(deferred?.wait_budget_ms);
        expect(String(deferred?.holders)).toBe("1");
        expect(String(deferred?.trigger)).toBe("turn");
        // Let the async admission loop observe each tick before advancing again.
        vi.advanceTimersByTime(999);
        await nextTurn();
        expect(finished, "sibling finished before its 1000 ms budget").toBe(
          false,
        );
        vi.advanceTimersByTime(1);
        await nextTurn();
        expect(finished, "sibling still waiting at 1000 ms").toBe(true);
        await sibling;
        expect(readClaims()).toEqual(claims);
        expect(seat.ends.length).toBe(0);
        expect(seat.starts.filter((s) => s.sid === "ses-sibling").length).toBe(
          0,
        );
      } finally {
        park.release();
        await holder;
        // A failed deadline assertion can leave the sibling asleep. Wake it
        // after releasing the holder so teardown cannot mask the failure.
        vi.runOnlyPendingTimers();
      }
      expect(readClaims()).toEqual([]);
      const holderEnd = seat.ends[0];
      expect(holderEnd?.sid).toBe("ses-holder");

      // The seat is free again: the next pass is admitted at once.
      await fire(capture, "ses-next");
      expect(seat.starts.filter((s) => s.sid === "ses-next").length).toBe(1);
      const nextStart = seat.starts.find((s) => s.sid === "ses-next");
      expect(nextStart?.ts ?? 0).toBeGreaterThanOrEqual(holderEnd?.ts ?? 0);
      // And the deferred sibling never wrote a start: it was cut at the gate,
      // not before it and not under the holder.
      expect(seat.starts.length).toBe(2);
    } finally {
      vi.useRealTimers();
      await capture.cleanup?.();
    }
  });
});

describe("session eviction during a model call", () => {
  for (const ending of ["completed", "host_cancelled"]) {
    test(`the seat stays held until the pass ends (${ending})`, async () => {
      const { seat, host } = fakeSeat();
      const park = deferredPark();
      seat.park = park.promise;
      const controller = new AbortController();
      const capture = arm(
        { ...host, cancellation: controller.signal },
        {
          captureModel: "fake/seat",
          captureEveryNTurns: 1,
          captureSeatLimit: 1,
        },
      );
      const probe = () =>
        admitCaptureSeat({
          seatKey: GLOBAL_SEAT_KEY,
          limit: 1,
          ttlMs: 5000,
          waitBudgetMs: 0,
        });
      const sid = "ses-evicted";
      session(sid).turnKey = "active";
      const holder = fire(capture, sid);
      try {
        await waitFor(() => seat.starts.length === 1);
        const claims = readClaims();
        expect(claims).toHaveLength(1);
        expect(peekTurn(sid)?.key).toBe("active");
        for (let i = 0; i < SESSION_CAP; i++) session(`ses-churn-${i}`);
        expect(peekTurn(sid)).toBeUndefined();

        expect((await probe()).outcome).toBe("deferred");
        expect(readClaims()).toEqual(claims);
        expect(seat.ends).toHaveLength(0);

        if (ending === "host_cancelled") controller.abort();
        else park.release();
        await holder;
        expect(evidenceOf("auto_capture_finish")[0]?.reason).toBe(ending);
        expect(readClaims()).toEqual([]);
        if (ending === "host_cancelled") expect(seat.ends).toHaveLength(0);
        const next = await probe();
        expect(next.outcome).toBe("admitted");
        if (next.outcome === "admitted") await releaseSeatClaim(next.claimId);
        expect(claims[0]?.expires_at).toBeGreaterThan(Date.now());
      } finally {
        park.release();
        await capture.cleanup?.();
      }
    });
  }
});

// Arm once before installing fake timers. A stalled phase must reach
// finally and restore the clock before Bun's outer test timeout.
function seatWatchdog() {
  const signal = AbortSignal.timeout(10_000);
  let phase = "capture setup";
  const timeout = new Promise<never>((_, reject) => {
    signal.addEventListener(
      "abort",
      () => reject(new Error(`Timed out waiting for ${phase}`)),
      { once: true },
    );
  });
  return {
    signal,
    wait(label: string, ...work: (Promise<void> | undefined)[]) {
      phase = label;
      return Promise.race([...work, timeout]);
    },
  };
}

// The gate records the wait before its first backoff. Leave the clock
// frozen through setup, then spend only the admission half of the request.
async function deferAtSeat(
  capture: ReturnType<typeof arm>,
  sid: string,
  watchdog: ReturnType<typeof seatWatchdog>,
) {
  let finished = false;
  const pass = fire(capture, sid)?.finally(() => {
    finished = true;
  });
  if (!pass) throw new Error(`No capture started for ${sid}`);
  for (;;) {
    await nextTurn();
    const wait = evidenceOf("auto_capture_deferred").find(
      (f) => f.session === sid,
    );
    if (wait) {
      expect(String(wait.holders)).toBe("1");
      expect(String(wait.wait_budget_ms)).toBe("300");
      expect(finished).toBe(false);
      vi.advanceTimersByTime(300);
      await watchdog.wait(`${sid} to defer after 300 ms of virtual time`, pass);
      return wait;
    }
    if (finished || watchdog.signal.aborted)
      throw new Error(`${sid} never reached the occupied seat`);
  }
}

describe("deferred-pass window", () => {
  test("a deferred pass keeps its window: the cursor advances only on completion", async () => {
    const { seat, host } = fakeSeat();
    const capture = arm(host, {
      captureModel: "fake/seat",
      captureEveryNTurns: 1,
      captureDelta: true,
      captureRequestTimeoutMs: 600,
    });

    const park = deferredPark();
    const watchdog = seatWatchdog();
    vi.useFakeTimers({ now: new Date(2026, 0, 1, 12) });
    try {
      // Phase 1: an uncontended pass completes and consumes its window.
      await watchdog.wait(
        "initial window to complete",
        fire(capture, "ses-window"),
      );
      expect(captureCursor("ses-window").msgs).toBe(2);

      // Phase 2: another session holds the seat; the window session's next
      // pass — a window that is NOT empty, so it reaches the gate — defers.
      // The cursor must not move: the work is delayed, not lost.
      seat.transcript = [...TRANSCRIPT, ...WINDOW_TWO];
      seat.park = park.promise;
      const holder = fire(capture, "ses-holder");
      await watchdog.wait("ses-holder to park", seat.parked, holder);
      expect(seat.starts.at(-1)?.sid).toBe("ses-holder");
      await deferAtSeat(capture, "ses-window", watchdog);
      expect(captureCursor("ses-window").msgs).toBe(2);
      expect(seat.ends.some((call) => call.sid === "ses-holder")).toBe(false);

      // Phase 3: the seat frees; the window session's next pass mines the
      // window the deferred pass kept — the new messages, on top of the
      // consumed prefix.
      park.release();
      await watchdog.wait("ses-holder to release the seat", holder);
      seat.park = undefined;
      seat.transcript = [
        ...seat.transcript,
        {
          role: "user" as const,
          text: "Third window: the incident review now schedules the blameless postmortem within two business days of the outage.",
        },
        {
          role: "assistant" as const,
          text: "The review cadence is recorded; the postmortem is scheduled within two business days.",
        },
      ];
      await watchdog.wait(
        "preserved window to complete after release",
        fire(capture, "ses-window"),
      );
      expect(captureCursor("ses-window").msgs).toBe(6);
      expect(seat.starts.filter((s) => s.sid === "ses-window").length).toBe(2);
    } finally {
      park.release();
      vi.runOnlyPendingTimers();
      vi.useRealTimers();
      await capture.cleanup?.();
    }
  });
});

describe("seat keying", () => {
  test("different model refs under one store root share the one seat", async () => {
    // The owner's named case, in-process form: two captures on DIFFERENT
    // model refs — a dual-model situation — compete for the same single
    // claim. The second waits out its own budget and defers; it never
    // reaches the model while the first holds. The gate key is a constant,
    // so the model ref decides what the evidence lines name, not who waits.
    const seatA = fakeSeat();
    const seatB = fakeSeat();
    const parkA = deferredPark();
    seatA.seat.park = parkA.promise;
    const captureA = arm(seatA.host, {
      captureModel: "fake/seat",
      captureEveryNTurns: 1,
    });
    const captureB = arm(seatB.host, {
      captureModel: "fake/other",
      captureEveryNTurns: 1,
      captureRequestTimeoutMs: 600,
    });

    const watchdog = seatWatchdog();
    vi.useFakeTimers({ now: new Date(2026, 0, 1, 12) });
    try {
      const holder = fire(captureA, "ses-a");
      await watchdog.wait("ses-a to park", seatA.seat.parked, holder);
      expect(seatA.seat.starts).toHaveLength(1);

      // A different model ref fires while the first is still parked: same
      // seat, so it waits, defers, and never reaches its model.
      const deferred = await deferAtSeat(captureB, "ses-b", watchdog);
      expect(seatB.seat.starts).toHaveLength(0);
      expect(seatA.seat.ends).toHaveLength(0);
      expect(String(deferred.model)).toBe("fake/other");
      expect(String(deferred.trigger)).toBe("turn");
      // One claim, constant key — the second capture never inserted a row.
      const claims = readClaims();
      expect(claims.length).toBe(1);
      expect(claims[0]?.seat_key).toBe(GLOBAL_SEAT_KEY);

      // The seat free, the other model ref is admitted — the bound
      // serializes, it does not exclude.
      parkA.release();
      await watchdog.wait("ses-a to release the seat", holder);
      seatB.seat.park = undefined;
      await watchdog.wait(
        "ses-b to complete after release",
        fire(captureB, "ses-b"),
      );
      expect(seatB.seat.starts.length).toBe(1);
    } finally {
      parkA.release();
      vi.runOnlyPendingTimers();
      vi.useRealTimers();
      await captureA.cleanup?.();
      await captureB.cleanup?.();
    }
  });

  test("at limit two, one pass's release leaves the sibling claim intact", async () => {
    // The sibling-claim hazard under the constant key: two passes of ONE
    // process hold two claims on the SAME seat (limit 2). The first release
    // must remove its own claim only — a release keyed by holder process
    // would delete the sibling's live claim here and free the seat under
    // it. This is the shape the pid-keyed-release mutant must turn red.
    const seatA = fakeSeat();
    const seatB = fakeSeat();
    const parkA = deferredPark();
    const parkB = deferredPark();
    seatA.seat.park = parkA.promise;
    seatB.seat.park = parkB.promise;
    const captureA = arm(seatA.host, {
      captureModel: "fake/seat",
      captureEveryNTurns: 1,
      captureSeatLimit: 2,
    });
    const captureB = arm(seatB.host, {
      captureModel: "fake/other",
      captureEveryNTurns: 1,
      captureSeatLimit: 2,
    });

    const holder = fire(captureA, "ses-a");
    await waitFor(() => seatA.seat.starts.length === 1);
    const other = fire(captureB, "ses-b");
    await waitFor(() => seatB.seat.starts.length === 1);
    // Both hold, under the one constant key.
    const claims = readClaims();
    expect(claims.length).toBe(2);
    expect(new Set(claims.map((c) => c.seat_key))).toEqual(
      new Set([GLOBAL_SEAT_KEY]),
    );

    parkB.release();
    await other;
    // B's release removed B's claim only: A is still parked, still holding,
    // in the SAME process.
    const remaining = readClaims();
    expect(remaining.length).toBe(1);
    expect(remaining[0]?.seat_key).toBe(GLOBAL_SEAT_KEY);

    parkA.release();
    await holder;
    await captureA.cleanup?.();
    await captureB.cleanup?.();
  });
});

describe("fail-open", () => {
  test("the console still names the gate error when the evidence log is unwritable", async () => {
    mkdirSync(gateDbPath(), { recursive: true });
    writeFileSync(evidenceDir(), "block the evidence directory");
    const { seat, host } = fakeSeat();
    const capture = arm(host, {
      captureModel: "fake/seat",
      captureEveryNTurns: 1,
    });
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await fire(capture, "ses-no-log");
      expect(seat.starts).toHaveLength(1);
      expect(droppedEvidenceWrites()?.dropped).toBeGreaterThan(0);
      expect(warn.mock.calls.map(([line]) => String(line))).toContainEqual(
        expect.stringMatching(/seat gate failed open.*message="[^"]+"/),
      );
    } finally {
      warn.mockRestore();
      await capture.cleanup?.();
    }
  });

  test("a broken gate mechanism admits the pass ungated, names the reason, and never rethrows", async () => {
    // Break the mechanism, not the store: a directory stands where the gate
    // database must be, so every admission open fails while the evidence
    // log stays writable.
    mkdirSync(gateDbPath(), { recursive: true });
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { seat, host } = fakeSeat();
      const capture = arm(host, {
        captureModel: "fake/seat",
        captureEveryNTurns: 1,
      });
      // The cadence trigger's pass proceeds ungated.
      await fire(capture, "ses-open");
      expect(seat.starts.length).toBe(1);
      const failed = evidenceOf("auto_capture_gate_failed");
      expect(failed.length).toBe(1);
      expect(String(failed[0]?.reason)).toBe("gate_unavailable");
      expect(String(failed[0]?.session)).toBe("ses-open");
      expect(String(failed[0]?.model)).toBe("fake/seat");
      const warned = warn.mock.calls
        .map((c) => String(c[0]))
        .some((m) => m.includes("seat gate failed open"));
      expect(warned).toBe(true);

      // The compaction trigger: a gate failure must never take the
      // compaction rethrow path — record and continue, on every trigger.
      // The passthrough guard makes a rethrow reject this await.
      await capture.onCompactCapture?.("ses-compact", [...TRANSCRIPT]);
      expect(seat.starts.filter((s) => s.sid === "ses-compact").length).toBe(1);
      await capture.cleanup?.();
    } finally {
      warn.mockRestore();
    }
  });
});

describe("knob parse", () => {
  test("the default is 1, an explicit 0 is unlimited with no gate database, and an invalid value warns and stays unlimited", async () => {
    // Ordered so the "no database" assertions run before the default arm
    // creates one: unlimited passes never touch the gate database at all.

    // Explicit 0: unlimited — today's behavior.
    const off = fakeSeat();
    const captureOff = arm(off.host, {
      captureModel: "fake/seat",
      captureEveryNTurns: 1,
      captureSeatLimit: 0,
    });
    await fire(captureOff, "ses-zero");
    expect(off.seat.starts.length).toBe(1);
    expect(seatGateDbExists()).toBe(false);
    await captureOff.cleanup?.();

    // Invalid values: one warning each, unlimited, no database. Booleans
    // are excluded on purpose — Number(true) is 1, the most aggressive
    // limit there is, and a typo must not buy it.
    for (const bad of [true, "banana", -1, 1.5]) {
      const options = {
        captureModel: "fake/seat",
        captureEveryNTurns: 1,
        captureSeatLimit: bad,
      };
      expect(checkOptions(options).warnings.map((w) => w.option)).toEqual([
        "captureSeatLimit",
      ]);
      const broken = fakeSeat();
      const captureBroken = arm(broken.host, options);
      await fire(captureBroken, `ses-bad-${String(bad)}`);
      expect(broken.seat.starts.length).toBe(1);
      expect(seatGateDbExists()).toBe(false);
      await captureBroken.cleanup?.();
    }

    // Default: the gate is ON at 1. A held seat produces a claim row.
    const on = fakeSeat();
    const park = deferredPark();
    on.seat.park = park.promise;
    const captureOn = arm(on.host, {
      captureModel: "fake/seat",
      captureEveryNTurns: 1,
    });
    const held = fire(captureOn, "ses-default");
    await waitFor(() => on.seat.starts.length === 1);
    expect(seatGateDbExists()).toBe(true);
    expect(readClaims().length).toBe(1);
    park.release();
    await held;
    await captureOn.cleanup?.();
  });
});

describe("suspension interaction", () => {
  test("a suspended session returns upstream of the gate and never consumes a slot", async () => {
    const { seat, host } = fakeSeat();
    const capture = arm(host, {
      captureModel: "fake/seat",
      captureEveryNTurns: 1,
    });
    // A permanent refusal on file for this session.
    seat.failOnce = new Error(
      "429 quota exhausted: free-tier model has no remaining quota",
    );
    await fire(capture, "ses-suspended");
    expect(
      evidenceOf("auto_capture_refused").some(
        (f) => String(f.reason) === "quota_exhausted",
      ),
    ).toBe(true);

    // Another session holds the seat. The suspended session's next pass
    // returns at the refusal check — upstream of the gate — so it holds
    // nothing and writes no wait-start line even though the seat is full.
    const park = deferredPark();
    seat.park = park.promise;
    const holder = fire(capture, "ses-holder");
    try {
      await waitFor(() => seat.starts.some((s) => s.sid === "ses-holder"));
      const claims = readClaims();
      expect(claims).toHaveLength(1);
      await fire(capture, "ses-suspended");
      // Suppression precedes even the transcript read. The holder still
      // owns the same claim when the suspended pass returns.
      expect(seat.reads).toEqual(["ses-suspended", "ses-holder"]);
      expect(readClaims()).toEqual(claims);
      expect(
        evidenceOf("auto_capture_deferred").some(
          (f) => String(f.session) === "ses-suspended",
        ),
      ).toBe(false);
      expect(seat.starts.map((s) => s.sid)).toEqual([
        "ses-suspended",
        "ses-holder",
      ]);
    } finally {
      park.release();
      await holder;
      await capture.cleanup?.();
    }
  });
});

describe("idle and compaction on one session", () => {
  test("the gate serializes an idle pass and a compaction pass that separate cooldown keys would run together", async () => {
    // The named consequence: idle and compaction use separate cooldown
    // keys, so today both triggers can run one session at once; with the
    // gate at N=1 the shared claim serializes them. This is a consequence
    // to carry, not a bug to fix.
    const { seat, host } = fakeSeat();
    const park = deferredPark();
    seat.park = park.promise;
    const capture = arm(host, {
      captureModel: "fake/seat",
      // The compaction pass's wait budget (half the timeout) is shorter
      // than the hold, and the holder's own request deadline is far enough
      // out that the serialization is observed before any timeout noise.
      captureRequestTimeoutMs: 6000,
    });

    // The idle trigger fires and holds the seat.
    seat.pushEvent("ses-both");
    await waitFor(() => seat.starts.length === 1);
    expect(seat.starts[0]?.sid).toBe("ses-both");

    // The compaction trigger fires at the same session while the idle pass
    // holds: separate cooldown key, so it is NOT deduped away — it reaches
    // the gate and defers on the shared claim.
    await capture.onCompactCapture?.("ses-both", [...TRANSCRIPT]);
    const deferred = evidenceOf("auto_capture_deferred").find(
      (f) => String(f.session) === "ses-both",
    );
    expect(deferred).toBeDefined();
    expect(String(deferred?.trigger)).toBe("compaction");
    // The compaction pass never reached the model while the idle pass held.
    expect(seat.starts.length).toBe(1);
    expect(seat.ends.length).toBe(0);

    park.release();
    await waitFor(() => seat.ends.length === 1);
    await capture.cleanup?.();
  });
});

describe("gate connection lifecycle", () => {
  async function expectSkippedRelease(claimId: string) {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await releaseSeatClaim(claimId);
      expect(warn.mock.calls).toHaveLength(1);
      expect(warn.mock.calls[0]?.[0]).toMatch(
        /seat claim release skipped.*no cached connection.*expir/i,
      );
      expect(heldGateDatabases()).not.toContain(gateDbPath());
    } finally {
      warn.mockRestore();
    }
  }

  test("an evicted handle warns on release and leaves the original expiry intact", async () => {
    const options = {
      seatKey: "fixture/eviction",
      limit: 1,
      ttlMs: 60000,
      waitBudgetMs: 0,
    };
    const first = await admitCaptureSeat(options);
    if (first.outcome !== "admitted") throw new Error(first.outcome);
    const claims = readClaims();
    expect(claims.map((claim) => claim.claim_id)).toEqual([first.claimId]);
    const memory = process.env.OPENCODE_MEMORY_DIR!;
    try {
      // Eight other roots fill the cache while the original claim is still outstanding.
      for (let i = 0; i < 8; i++) {
        process.env.OPENCODE_MEMORY_DIR = join(root, `other-${i}`);
        const other = await admitCaptureSeat(options);
        if (other.outcome !== "admitted") throw new Error(other.outcome);
        await releaseSeatClaim(other.claimId);
      }
    } finally {
      process.env.OPENCODE_MEMORY_DIR = memory;
    }
    expect(heldGateDatabases()).not.toContain(gateDbPath());
    await expectSkippedRelease(first.claimId);
    expect(readClaims()).toEqual(claims);
  });

  test("a released claim's connection stays cached until a teardown closes it", async () => {
    // The measured fact behind the Windows EBUSY: release empties the claim
    // table but NOT the handle. Release touches the connection cache — it
    // never closes it — so the file stays open for the life of the process
    // unless a teardown says so. The pin asserts the handle set directly:
    // whether unlink would fail is not observable portably (POSIX allows it
    // either way), the handle count is.
    const admission = await admitCaptureSeat({
      seatKey: "fixture/local",
      limit: 1,
      ttlMs: 5000,
      waitBudgetMs: 0,
    });
    expect(admission.outcome).toBe("admitted");
    await releaseSeatClaim((admission as { claimId: string }).claimId);

    // The claim is gone...
    expect(readClaims()).toEqual([]);
    // ...and the handle is not: one cached connection, the gate database.
    const held = heldGateDatabases();
    expect(held).toHaveLength(1);
    expect(held[0]?.endsWith(".capture-gate.sqlite")).toBe(true);

    // The teardown close empties the handle set.
    closeAllGateDatabases();
    expect(heldGateDatabases()).toEqual([]);
  });

  test("the process exit registration closes gate connections, mirroring the store lock", () => {
    // The store lock registers the same hook for the same reason; the gate
    // follows the convention. The registration itself is the portable
    // observable — an exit handler's effect cannot be seen from inside the
    // process that is exiting.
    expect(process.listeners("exit")).toContain(closeAllGateDatabases);
  });

  test("the default teardown close releases gate handles alongside lock handles", async () => {
    // The Windows teardown guard, portable form: the retry loop's DEFAULT
    // closeIdle must close gate connections, not just lock ones. A delete
    // that always refuses EBUSY stands in for Windows — the loop's first
    // act is the idle close, so the handle must be gone when it reports.
    const admission = await admitCaptureSeat({
      seatKey: "fixture/teardown",
      limit: 1,
      ttlMs: 5000,
      waitBudgetMs: 0,
    });
    expect(admission.outcome).toBe("admitted");
    expect(heldGateDatabases()).toHaveLength(1);

    const cleaned = removeWhileBusy(
      "osi-gate-teardown",
      () => {
        throw Object.assign(new Error("resource busy"), { code: "EBUSY" });
      },
      {
        budgetMs: 0,
        held: () => [],
        sleep: () => {},
        warn: () => {},
      },
    );
    expect(cleaned).toBe(false);
    expect(heldGateDatabases()).toEqual([]);
    // The claim outlived its handle: the table is coordination state, and
    // closing the connection does not delete rows. (The file goes with the
    // store root; a live claim's TTL owns any recovery.)
    expect(removeStore(join(root, "memory"))).toBe(true);
    await expectSkippedRelease((admission as { claimId: string }).claimId);
    expect(existsSync(join(root, "memory"))).toBe(false);
  });
});
