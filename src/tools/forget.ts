// The memory_forget tool, extracted from index.ts. Schema, description
// and handler are byte-identical to the pre-split source; closure access arrives
// through ToolDeps.
import type { ToolRegister } from "./deps.ts";
import { pruneMemory } from "../store/prune.ts";
import { ForgetArgs, validated } from "./schema.ts";

export const register: ToolRegister = (editor, deps) => {
  const { toolIds, bindSessionIdentity } = deps;
  editor.add(
    validated(ForgetArgs, {
      name: "memory_forget",
      description:
        "Delete memories by scope and type. Snapshots first, logs the reason for audit, never touches a repo.",
      async execute(args, context): Promise<{ content: string }> {
        const { sid } = toolIds(context);
        // Identity before the prune's repo floor: resolve the session
        // from the host (messages, then session row) before pruneMemory
        // captures the Reader, so an unseen serve-host session is partitioned
        // by its own repository, not the instance's provisional binding.
        await bindSessionIdentity(sid);
        // Same entry authority as memory_remember/memory_update: a durable
        // DELETE needs a resolvable owner like a durable write does. The
        // unresolved caller reads global rows only, so it may not wipe them
        // either — refused and recorded before the prune touches anything.
        const ownerless = deps.ownerlessWriter(sid);
        if (ownerless)
          return await deps.refuseOwnerlessWrite(ownerless, "forget");
        const res = await pruneMemory(args.scope, args.type, args.reason, sid);
        if (res.error)
          return {
            content: `memory_forget PARTIAL: deleted row(s) ${res.deleted.map((d) => d.memory.ts).join(", ")}; stopped: ${res.error}. Rejection tombstones or audit lines may be incomplete. Inspect memory_evidence / memory_undo before retrying.`,
          };
        if (!res.deleted.length)
          return {
            content: res.preserved?.length
              ? `Preserved ${res.preserved.length} user-stated ${args.type} ` +
                `memory(s) in ${args.scope}: the agent cannot delete what the ` +
                `user stated — only the user may remove them (the viewer). ` +
                `Nothing was deleted.`
              : `No memories found for ${args.type} in ${args.scope}`,
          };
        const preservedNote = res.preserved?.length
          ? ` Preserved ${res.preserved.length} user-stated row(s) ` +
            `(${res.preserved.map((d) => d.memory.ts).join(", ")}): only the ` +
            `user may delete those.`
          : "";
        return {
          content: `Deleted ${res.deleted.length} ${args.type} memory(s) from ${args.scope}.${preservedNote} Audit: ${res.audit}`,
        };
      },
    }),
  );
};
