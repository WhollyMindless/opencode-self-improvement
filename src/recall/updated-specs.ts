import type { Memory } from "../store/model/memory.ts";
import { isInjectable } from "../store/model/predicates.ts";

// Updating prose or keywords removes capture-only authority. That must not
// silently settle a dispute in favor of another row. Follow update edges
// backwards only from visible, unclassified successors. Never render history
// or carry a quote, requirement or verdict onto the new text.
export function updatedSpecs(
  rows: readonly Memory[],
  store: readonly Memory[],
) {
  const predecessors = new Map<string, Memory[]>();
  for (const m of store) {
    if (
      !m.superseded_by ||
      (m.reason !== "update" && m.reason !== "human_edit")
    )
      continue;
    const prior = predecessors.get(m.superseded_by);
    if (prior) prior.push(m);
    else predecessors.set(m.superseded_by, [m]);
  }
  const retired = new Map<string, Memory[]>();
  if (!predecessors.size) return retired;
  const pending = rows.filter((m) => !m.klass && predecessors.has(m.ts));
  for (const next of pending) {
    const previous = predecessors.get(next.ts);
    if (!previous) continue;
    predecessors.delete(next.ts);
    for (const m of previous) {
      if (
        (m.repo ?? "global") !== (next.repo ?? "global") ||
        (m.repo && m.repoPath !== next.repoPath) ||
        (m.reason === "update" &&
          (m.type !== next.type || m.scope !== next.scope)) ||
        !isInjectable({ ...m, superseded_by: undefined })
      )
        continue;
      if (!m.klass) pending.push(m);
      else if (m.klass === "spec" && m.ref) {
        const group = retired.get(m.ref);
        if (group) group.push(m);
        else retired.set(m.ref, [m]);
      }
    }
  }
  return retired;
}
