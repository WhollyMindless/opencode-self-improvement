import type { CompactionEvent } from "../host/lifecycle.ts";
import type { MemoryHost } from "../host/runtime.ts";

/** Check the original ports before attribution wraps them in callable methods. */
export function checkHostPorts(host: MemoryHost): void {
  if (typeof host.tools?.registerTools !== "function")
    throw new Error("Memory host requires tools.registerTools");
  if (typeof host.lifecycle?.register !== "function")
    throw new Error("Memory host requires lifecycle.register");
  if (
    host.installCommands !== undefined &&
    typeof host.installCommands !== "function"
  )
    throw new Error("Invalid memory host installCommands");
  checkDirectoryPort(host.tools.directories);
}

function checkDirectoryPort(directories: MemoryHost["tools"]["directories"]) {
  if (
    !directories ||
    (typeof directories !== "object" && typeof directories !== "function")
  )
    throw new Error("Memory host requires tools.directories");
}

/** Optional sources can become readable during lifecycle registration. */
export function checkDirectoryLookups(
  directories: MemoryHost["tools"]["directories"],
): void {
  checkDirectoryPort(directories);
  for (const key of ["fromTranscript", "fromSession"] as const) {
    const lookup = directories[key];
    if (lookup !== undefined && typeof lookup !== "function")
      throw new Error(`Invalid memory host tools.directories.${key}`);
  }
}

type Declared = MemoryHost["capabilities"];
type Mode = Declared["compaction"];
const modes: readonly Mode[] = ["combined", "split", "unavailable"];

/** A JavaScript adapter can bypass the public TypeScript contract. */
export function checkDeclarations(c: Declared): void {
  function invalid(field: string): never {
    throw new Error(`Invalid memory host capability: ${field}`);
  }
  for (const key of [
    "tools",
    "identityEvents",
    "usageReceipts",
    "toolEvents",
    "promptEvents",
  ] as const)
    if (typeof c?.[key] !== "boolean") invalid(key);
  for (const key of ["system", "toolResults", "observedToolResults"] as const)
    if (typeof c.context?.[key] !== "boolean") invalid(`context.${key}`);
  if (
    ![
      "changes-conversation-prefix",
      "preserves-conversation-prefix",
      "unknown",
      "unavailable",
    ].includes(c.context.promptDependentCache)
  )
    invalid("context.promptDependentCache");
  if (!modes.includes(c.compaction)) invalid("compaction");
  if (!["awaited", "best-effort", "unknown"].includes(c.shutdown?.cooperative))
    invalid("shutdown.cooperative");
  if (!["no-cleanup", "unknown"].includes(c.shutdown.forcedExit))
    invalid("shutdown.forcedExit");
}

/** Both modes use the same port. Only a delivered event distinguishes them. */
export function compactionCheck(host: MemoryHost) {
  const registering = new Set<Mode>();
  const warned = new Set<string>();
  let ready = false;
  const mismatch = (declared: Mode, observed: Mode) =>
    `Memory host compaction declared ${declared}, observed ${observed}`;
  return {
    observe(phase: CompactionEvent["phase"]) {
      const observed =
        phase === "prepare" || phase === "complete" ? "split" : "combined";
      if (!ready) {
        registering.add(observed);
        return;
      }
      // Runtime inspection is live. An unreadable declaration must never
      // interrupt the anchor, capture or epoch invalidation.
      let message = "Cannot verify memory host compaction declaration";
      try {
        const declared = host.capabilities.compaction;
        if (declared === observed) return;
        if (modes.includes(declared)) message = mismatch(declared, observed);
      } catch {
        // Keep adapter errors and invalid values out of diagnostics.
      }
      if (warned.has(message)) return;
      warned.add(message);
      console.warn(`[opencode-self-improvement] ${message}`);
    },
    verify(declared: Mode) {
      for (const observed of registering)
        if (observed !== declared)
          throw new Error(mismatch(declared, observed));
      ready = true;
    },
  };
}
