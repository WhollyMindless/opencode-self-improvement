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
  const directories = host.tools.directories;
  if (!directories || typeof directories !== "object")
    throw new Error("Memory host requires tools.directories");
  for (const key of ["fromTranscript", "fromSession"] as const) {
    const lookup = directories[key];
    if (lookup !== undefined && typeof lookup !== "function")
      throw new Error(`Invalid memory host tools.directories.${key}`);
  }
}

type Declared = MemoryHost["capabilities"];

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
  if (!["combined", "split", "unavailable"].includes(c.compaction))
    invalid("compaction");
  if (!["awaited", "best-effort", "unknown"].includes(c.shutdown?.cooperative))
    invalid("shutdown.cooperative");
  if (!["no-cleanup", "unknown"].includes(c.shutdown.forcedExit))
    invalid("shutdown.forcedExit");
}

/** Both modes use the same port. Only a delivered event distinguishes them. */
export function compactionCheck() {
  type Mode = Declared["compaction"];
  const seen = new Set<Mode>();
  let declared: Mode | undefined;
  const mismatch = (mode: Mode) =>
    `Memory host compaction declared ${declared}, observed ${mode}`;
  return {
    observe(phase: CompactionEvent["phase"]) {
      const mode =
        phase === "prepare" || phase === "complete" ? "split" : "combined";
      if (seen.has(mode)) return;
      seen.add(mode);
      if (declared !== undefined && mode !== declared)
        console.warn(`[opencode-self-improvement] ${mismatch(mode)}`);
    },
    verify(mode: Mode) {
      declared = mode;
      for (const observed of seen)
        if (observed !== declared) throw new Error(mismatch(observed));
    },
  };
}
