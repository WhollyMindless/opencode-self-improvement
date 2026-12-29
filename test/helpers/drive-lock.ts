import { vi } from "bun:test";
import { setImmediate as nextTurn } from "node:timers/promises";

// Run only an isolated lock operation here. Every scheduled timer in this
// scope counts, including the FIFO wait. SQLite and file I/O stay real.
// Yield to I/O between timers so each retry sees its own scheduled instant.
export async function driveLock<T>(
  acquire: () => Promise<T>,
  beforeTimer?: (attempt: number) => void | Promise<void>,
) {
  const watchdog = AbortSignal.timeout(10_000);
  vi.useFakeTimers();
  try {
    const started = performance.now();
    let done = false;
    let timerSteps = 0;
    const result = acquire()
      .then(
        (value) => ({ value }),
        (error: unknown) => ({ error: String(error) }),
      )
      .finally(() => {
        done = true;
      });
    while (!done) {
      await nextTurn();
      if (!done && watchdog.aborted)
        throw new Error(
          `Lock did not settle after ${timerSteps} timer steps at virtual ${performance.now()}ms`,
        );
      if (!done && vi.getTimerCount()) {
        timerSteps++;
        // A real holder may need to exit before the next virtual retry.
        const ready = beforeTimer?.(timerSteps);
        if (ready) await ready;
        vi.advanceTimersToNextTimer();
      }
    }
    return {
      result: await result,
      timerSteps,
      waited: performance.now() - started,
    };
  } finally {
    vi.useRealTimers();
  }
}
