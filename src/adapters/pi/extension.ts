// Upstream Pi 1.7.0 (@earendil-works/pi-coding-agent), developed with Bun 1.4.4.
// integration/pi pins the SDK and exercises its actual loader and dispatcher.
//
// The engine runs on both runtimes: the store locks through `node:sqlite`,
// and the file, glob and process primitives are Node-native, so Pi's
// published Node launcher loads this extension as-is. The former
// Node-declines guard (#615) retired when #612 landed the port; integration
// /pi/node-launcher.test.ts now pins the opposite contract — a Node-launched
// session must come up with memory ON.
//
// What still holds from the guard's reasoning: Pi treats an extension that
// throws while loading as fatal for the session — exit 1, no model call — so
// runtime detection must never throw. Genuine misconfiguration (an unusable
// store, a config the engine cannot honour) still throws out of
// installPiMemory below, where failing loudly is the only way the user learns
// memory is off; that is a deliberate, reported failure, not a runtime cliff.
import type { PiAPI, PiMemoryConfig } from "./runtime.ts";

export function createPiMemory(config: PiMemoryConfig = {}) {
  return async (pi: PiAPI): Promise<void> => {
    const { installPiMemory } = await import("./runtime.ts");
    await installPiMemory(pi, config);
  };
}

export default createPiMemory();
