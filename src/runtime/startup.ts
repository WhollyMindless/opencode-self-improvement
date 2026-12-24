import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { parseModelRef } from "../capture/candidates.ts";
import { injectBudget } from "../core/config/budgets.ts";
import { guarded } from "../core/hooks.ts";
import { readTextFile } from "../core/runtime/fs.ts";
import type { MemoryCaptureHost } from "../host/capture.ts";
import type { MemoryHost } from "../host/runtime.ts";
import { loadAll } from "../store/files/load.ts";
import { record } from "../telemetry/record.ts";
import type { configureAutoCapture } from "./capture.ts";

const setupInstance = randomUUID();
let setupSequence = 0;

/** Report configured capture state without coupling it to a host's API shape. */
export async function recordStartup(
  capture: MemoryCaptureHost,
  getCapabilities: () => MemoryHost["capabilities"],
  options: Record<string, unknown>,
  settings: ReturnType<typeof configureAutoCapture>["settings"],
): Promise<void> {
  await guarded("plugin_load heartbeat", async () => {
    let pluginVersion = "unknown";
    // Which COPY of this plugin the host actually loaded. Version alone could
    // not answer it: a checkout and the published package it came from share
    // a version, and the npm cache has held a stale one while a session ran
    // against something else entirely. The heartbeat now names the directory,
    // so "is my change live?" is one grep instead of an afternoon.
    let entryDir = "unknown";
    try {
      const pkg = JSON.parse(
        await readTextFile(new URL("../../package.json", import.meta.url)),
      ) as { version?: unknown };
      if (typeof pkg?.version === "string") pluginVersion = pkg.version;
    } catch {
      // a heartbeat with an unknown version still beats no heartbeat
    }
    try {
      entryDir = fileURLToPath(new URL("../../", import.meta.url));
    } catch {
      // same: the version line is still worth emitting
    }
    // Auto-capture is armed unless the config opts it out: an absent key
    // means on, so the switch is read as a negative opt-out.
    const wantCapture = options.autoCapture !== false;
    // an omitted captureModel is a valid arm — the capture inherits
    // the session's model (session.context) or the host default. Only an
    // explicit but malformed string is invalid_model.
    const captureModelOpt = options.captureModel;
    const modelOk =
      captureModelOpt === undefined || !!parseModelRef(captureModelOpt);
    const keys = ["turnEndEvents", "generateText", "readTranscript"] as const;
    const capabilities = keys
      .filter((key) => typeof capture[key] === "function")
      .map((key) => capture.capabilityLabels?.[key] ?? key);
    // The config-derived reading: what the switches and the host shape say.
    // captureOnCompact alone is a distinct misconfiguration (the runtime warns
    // about it and stays disabled) — name it, or "off (default)" and "wrong
    // switch set" share one line.
    const configState = !wantCapture
      ? options.captureOnCompact === true
        ? "switch_mismatch"
        : "off"
      : !modelOk
        ? "invalid_model"
        : capabilities.length < 3
          ? "no_capabilities"
          : "on";
    // The adapter may have disabled capture itself (an unverifiable host
    // shutdown contract). Its cause outranks every config-derived reading, so
    // it is folded AHEAD of the whole ladder above: a self-disable path that
    // leaves `options.autoCapture` alone still reports why capture will not
    // run, instead of writing "on". It also precedes `switch_mismatch`, because
    // a user with captureOnCompact on and a failed verification is disabled by
    // the plugin, not by their switch.
    const captureState = capture.captureDisabledReason ?? configState;
    const active = captureState === "on" ? settings : undefined;
    const triggers: string[] = [];
    let policy: string | undefined;
    if (active) {
      const { compaction, usageReceipts } = getCapabilities();
      if (captureModelOpt !== undefined) policy = "explicit";
      else if (!capture.defaultModel || active.lookupSource === "session")
        policy = "session_only";
      else if (active.lookupSource === "host_default")
        policy = "session_then_host_default";
      else policy = "session_then_host_lookup";
      triggers.push("idle");
      if (options.captureOnCompact !== false && compaction !== "unavailable")
        triggers.push("compaction");
      if (usageReceipts && active.captureEveryNTurns) triggers.push("turn");
    }
    await record(
      "plugin_load",
      {
        version: pluginVersion,
        entry: entryDir,
        capture: captureState,
        capture_on_compact: options.captureOnCompact !== false,
        capture_triggers: `[${triggers.join(",")}]`,
        capture_model_policy: policy,
        capture_request_timeout_ms: active?.requestTimeoutMs,
        capture_every_n_turns: active?.captureEveryNTurns,
        capture_extra_inference: !!active,
        capabilities: `[${capabilities.join(",")}]`,
        subscribed: `[${capture.subscribedEvents.join(",")}]`,
        inject_budget: injectBudget(),
        store_rows: (await loadAll()).length,
        setup_instance: setupInstance,
        setup_seq: ++setupSequence,
      },
      false,
    );
  });
}
