// Upstream Pi 1.7.0 (@earendil-works/pi-coding-agent), developed with Bun 1.4.4.
// integration/pi pins the SDK and exercises its actual loader and dispatcher.
import type { PiAPI, PiMemoryConfig } from "./runtime.ts";

/**
 * The one screen a Node-launched Pi shows for this plugin. Pi treats an
 * extension that throws while loading as fatal for the session — exit 1, no
 * model call, and its only hint is to start Pi with extensions disabled — so an
 * unsuitable runtime must disable the plugin rather than refuse to start the
 * host. The command is pasteable because the host already resolved this entry
 * point; pointing at a file inside a repository would be wrong in an installed
 * package.
 */
export function bunRequiredWarning(cli: string): string {
  return [
    "[memory] disabled: the memory engine needs Bun and this Pi session is running on Node.",
    `[memory] start memory-enabled Pi with: bun "${cli}"`,
    "[memory] no memory tools or commands were registered; the rest of Pi is unaffected.",
  ].join("\n");
}

export function createPiMemory(config: PiMemoryConfig = {}) {
  return async (pi: PiAPI): Promise<void> => {
    if (typeof Bun === "undefined") {
      // Decline completely: no tools, no commands, no capture hooks. Genuine
      // misconfiguration — an unusable store, a config the engine cannot honour
      // — still throws out of installPiMemory below, where failing loudly is
      // the only way the user learns memory is off.
      console.warn(bunRequiredWarning(process.argv[1] ?? "pi"));
      return;
    }
    const { installPiMemory } = await import("./runtime.ts");
    await installPiMemory(pi, config);
  };
}

export default createPiMemory();
