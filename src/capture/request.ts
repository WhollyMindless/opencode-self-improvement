/** A request deadline, independent of when (or whether) the runtime is disposed. */
export class CaptureRequestError extends Error {
  readonly reason: "request_timeout" | "host_cancelled" | "host_shutdown";
  constructor(reason: "request_timeout" | "host_cancelled" | "host_shutdown") {
    super(reason);
    this.reason = reason;
    this.name = "CaptureRequestError";
  }
}

export function captureRequestTimeout(
  options: Record<string, unknown>,
): number {
  const value = options.captureRequestTimeoutMs ?? 60_000;
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value <= 0 ||
    value > 2_147_483_647
  )
    throw new Error(
      "captureRequestTimeoutMs must be a positive integer no greater than 2147483647",
    );
  return value;
}

/** Bound host reads and generation; never interrupt an admitted local write gate. */
export function createCaptureRequest(
  timeoutMs: number,
  cancellation?: AbortSignal,
) {
  const controller = new AbortController();
  const cancel = () =>
    controller.abort(
      new CaptureRequestError(
        cancellation?.reason === "host_shutdown"
          ? "host_shutdown"
          : "host_cancelled",
      ),
    );
  const timer = setTimeout(
    () => controller.abort(new CaptureRequestError("request_timeout")),
    timeoutMs,
  );
  if (cancellation?.aborted) cancel();
  else cancellation?.addEventListener("abort", cancel, { once: true });
  return {
    signal: controller.signal,
    async run<T>(work: (signal: AbortSignal) => T | Promise<T>): Promise<T> {
      controller.signal.throwIfAborted();
      const aborted = Promise.withResolvers<never>();
      const onAbort = () => aborted.reject(controller.signal.reason);
      controller.signal.addEventListener("abort", onAbort, { once: true });
      try {
        // Hosts must forward the signal. The rejection also protects the store
        // from a legacy SDK which ignores it and returns an answer much later.
        const response = Promise.resolve().then(() => {
          controller.signal.throwIfAborted();
          return work(controller.signal);
        });
        return await Promise.race([response, aborted.promise]);
      } finally {
        controller.signal.removeEventListener("abort", onAbort);
      }
    },
    /** Admission may defer early. The original request deadline still bounds all work. */
    async waitForAdmission<T>(
      owner: Promise<T>,
      budgetMs: number,
    ): Promise<T | null> {
      let deadline: ReturnType<typeof setTimeout> | undefined;
      try {
        const expired = new Promise<null>((resolve) => {
          deadline = setTimeout(() => resolve(null), budgetMs);
        });
        return await this.run(() => Promise.race([owner, expired]));
      } finally {
        clearTimeout(deadline);
      }
    },
    finish() {
      clearTimeout(timer);
      cancellation?.removeEventListener("abort", cancel);
    },
  };
}
