import type { CaptureLifetime } from "../../host/capture-lifetime.ts";

/** Exercise the installed dispatcher's limit without a session, provider or store. */
export async function verifyOhMyPiLifetime(installedSDK?: unknown): Promise<{
  shutdownGrantMs: number;
}> {
  // The host rewrites literal SDK imports to its own instance. This optional
  // SDK is deliberately absent from the core/OpenCode dependency tree.
  const sdk =
    installedSDK ??
    (await import(
      // @ts-expect-error -- runtime-only SDK supplied by oh-my-pi's extension loader
      "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner"
    ));
  const declared = sdk.SESSION_SHUTDOWN_HANDLER_TIMEOUT_MS;
  if (!Number.isSafeInteger(declared) || declared <= 0)
    throw new Error("oh-my-pi does not expose a valid shutdown grant");
  const release = Promise.withResolvers<void>();
  const extension = {
    path: "memory-host-contract-probe",
    handlers: new Map([["session_shutdown", [() => release.promise]]]),
  };
  const runner = new sdk.ExtensionRunner([extension], {}, "", {}, {});
  // Only the event dispatcher is under test; none of the session/UI services
  // are used. The real timeout machinery still creates its scoped context.
  runner.createContext = () => ({ ui: {} });
  let observed: number | undefined;
  runner.emitError = (error: { error: string }) => {
    const match = /^handler timed out after (\d+)ms$/.exec(error.error);
    if (match) observed = Number(match[1]);
  };
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  try {
    // Installation diagnostics must fail if the host never finishes the probe.
    // This is not a capture drain and does not govern a live capture request.
    await Promise.race([
      runner.emit({ type: "session_shutdown", reason: "quit" }),
      new Promise<never>((_, reject) => {
        watchdog = setTimeout(
          () =>
            reject(new Error("Host shutdown contract probe did not finish")),
          Math.max(10_000, declared * 2),
        );
      }),
    ]);
    if (observed === undefined || observed !== declared)
      throw new Error(
        "oh-my-pi dispatcher does not honor its exported shutdown grant",
      );
    return { shutdownGrantMs: observed };
  } finally {
    clearTimeout(watchdog);
    release.resolve();
  }
}

let verification: ReturnType<typeof verifyOhMyPiLifetime> | undefined;
/** The installed SDK supplies the allowance; the adapter does not pin it. */
export async function ohMyPiCaptureLifetime(
  installedSDK?: unknown,
): Promise<CaptureLifetime> {
  if (!installedSDK) verification ??= verifyOhMyPiLifetime();
  const actual = await (installedSDK
    ? verifyOhMyPiLifetime(installedSDK)
    : verification!);
  return {
    shutdownGrantMs: actual.shutdownGrantMs,
    verify: async () => ({ ...actual }),
  };
}
