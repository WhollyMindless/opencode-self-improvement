// Context surfaces: a small system digest, a capped open-thread frontier, and
// relevance-ranked memory frozen per epoch by src/inject/epochs.ts. These ride the
// session context hook's system parts. Contextual pull appends relevant memory
// to grep/glob/read results. Evidence is never injected.
import { createHash } from "node:crypto";
import { loadAll } from "../store/files/load.ts";
import { type Memory } from "../store/model/memory.ts";
import { isInjectable } from "../store/model/predicates.ts";
import { readerFromSid, visibleTo } from "../store/model/visibility.ts";
import { cmpTs } from "../core/cmp-ts.ts";
import { updatedSpecs } from "../recall/updated-specs.ts";
import { formatMemory } from "./format.ts";

// Deterministic fingerprint of the rows that can affect injection. Hash the
// rendered row, full id and search aliases in load order. An incomplete
// consolidation can change aliases without retiring the other row.
// This does not track changes to other unrendered metadata.
// The epoch still compares rendered bytes before crediting a new delivery.
// Keep the original encoding for rows without aliases.
export async function storeVersion(
  rows?: Memory[],
  sid?: string,
  store?: readonly Memory[],
): Promise<string> {
  // Repo-scoped: model-facing reads see the caller's repo + global rows.
  const mems = (rows ?? visibleTo(await loadAll(), readerFromSid(sid))).filter(
    isInjectable,
  );
  if (!mems.length) return "0:";
  let max = "";
  const hash = createHash("sha256");
  for (const m of mems) {
    if (cmpTs(m.ts, max) > 0) max = m.ts;
    const line = formatMemory(m);
    hash.update(
      JSON.stringify(
        m.kw?.length || m.files?.length
          ? [m.ts, line, m.kw, m.files]
          : [m.ts, line],
      ),
    );
    hash.update("\n");
  }
  // Blocking or restoring an edited predecessor changes the dispute
  // without moving any active row. Only hash inputs that can veto a spec.
  if (store && mems.some((m) => m.klass === "spec")) {
    const history = updatedSpecs(mems, store);
    const refs = new Set(
      mems.filter((m) => m.klass === "spec").map((m) => m.ref),
    );
    for (const [ref, group] of history) {
      if (refs.has(ref))
        for (const m of group)
          hash.update(JSON.stringify([ref, m.ts, m.claim]));
    }
  }
  return `${mems.length}:${max}:${hash.digest("hex")}`;
}
