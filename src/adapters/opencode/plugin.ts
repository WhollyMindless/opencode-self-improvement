import type { Plugin } from "@opencode/plugin/promise/plugin";
import { setupMemory } from "opencode-self-improvement/host";
import type { PluginCtx } from "./context.ts";
import { createOpenCodeMemoryHost } from "./memory-host.ts";

// Type-only SDK import: published installs have runtime dependencies only.
const plugin: Plugin = {
  id: "opencode-self-improvement",
  async setup(raw) {
    const ctx: PluginCtx = raw;
    let invalidCaptureOptions = false;
    const host = createOpenCodeMemoryHost(ctx, () => {
      invalidCaptureOptions = true;
    });
    const runtime = await setupMemory(host, {
      invalidCaptureOptions,
      directory: ctx.location?.directory,
      options: ctx.options,
    });
    return () => runtime.dispose();
  },
};

export const SelfImprovement = plugin;
export default plugin;
