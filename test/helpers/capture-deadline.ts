import { spyOn } from "bun:test";
import * as requests from "../../src/capture/request.ts";

/**
 * Hold only the next capture's deadline. The factory arms one timer
 * synchronously. Restore setTimeout before any provider, seat or store work
 * can run so that retries and test watchdogs still use real time.
 */
export function holdCaptureDeadline(deadlineMs: number) {
  const create = requests.createCaptureRequest;
  let fire: (() => void) | undefined;
  const factory = spyOn(
    requests,
    "createCaptureRequest",
  ).mockImplementationOnce((ms, cancellation) => {
    const timer = spyOn(globalThis, "setTimeout");
    try {
      const request = create(ms, cancellation);
      const result = timer.mock.results[0];
      if (
        ms === deadlineMs &&
        timer.mock.calls.length === 1 &&
        timer.mock.calls[0][1] === ms &&
        result?.type === "return"
      ) {
        clearTimeout(result.value);
        fire = timer.mock.calls[0][0];
      }
      return request;
    } finally {
      timer.mockRestore();
    }
  });
  return {
    expire() {
      if (!fire) throw new Error("capture request deadline was not armed");
      fire();
      fire = undefined;
    },
    restore() {
      factory.mockRestore();
      // A failed setup assertion must not strand cleanup on a held request.
      fire?.();
    },
  };
}
