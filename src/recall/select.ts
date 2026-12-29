// The one model-facing selection path. Every channel that renders stored rows
// to the model — the injection builder, the recall tool, the contextual pull —
// selects through here, so the filter chain cannot drift between sites: the
// withheld-row filter, the contradiction surface and the verified tier are one
// body, and a new site inherits all of them by calling this function. The trap
// this closes: a tier that lives at some sites and not others — a contradicted
// fix-claim rendered plain wherever the check was missing, or ran over one lane
// of the selection instead of all of it.
import { isInjectable } from "../store/model/predicates.ts";
import type { Memory } from "../store/model/memory.ts";
import { type Reader, isVisibleTo } from "../store/model/visibility.ts";
import {
  conflictLine,
  disputedSpecs,
  findConstant,
  valuesAgree,
} from "./conflicts.ts";
import { certificatesFor } from "./verify.ts";

export interface ModelFacingSelection {
  /** The rows a model-facing read may render, in store order. */
  rows: Memory[];
  /**
   * Contradiction-rendered copies: a shallow copy whose content is the flagged
   * CONFLICT line. `rows` keeps the stored originals, so the use ledger and
   * attribution still key on stored rows.
   */
  conflict: ReadonlyMap<Memory, Memory>;
  /**
   * Verified-tier copies, composed over the conflict copies: a row that is
   * both renders the verified upgrade of its CONFLICT text, never the stored
   * original. Render a row as `verified.get(m) ?? conflict.get(m) ?? m`.
   */
  verified: ReadonlyMap<Memory, Memory>;
}

export interface ModelFacingOptions {
  /**
   * Repo directory the code check reads — the caller's OWN repo (its reader's
   * scope), never an ambient one. Absent means no conflict check: contradicted
   * rows render plainly, exactly as before the surface existed.
   */
  repoDir?: string;
  /**
   * Contradiction surface on/off. A caller that must not read workspace code
   * passes false; the shipped channels pass it with their reader's repo.
   */
  conflictCheck?: boolean;
}

/**
 * Select the rows a model-facing read may render, and the copies to render
 * them as. The filter (withheld rows: superseded, quarantined, init-stamp,
 * plus repo visibility) runs here and only here; the contradiction surface
 * code-checks EVERY kept row that declared a ref/claim/klass — not one lane of
 * the selection, which is the gap that let an untagged or over-cap row render
 * plain where the check ran; the verified tier runs over the same rows, keyed
 * on object identity.
 */
export function modelFacingRows(
  rows: readonly Memory[],
  reader: Reader,
  opts: ModelFacingOptions = {},
): ModelFacingSelection {
  // The one filter. Both predicates are per row and pure; the order is this
  // module's alone. Withholding is read-side only: the store file keeps the
  // row, and non-model-facing reads (viewer, export, undo, forget) still see
  // it.
  const kept = rows.filter((m) => isInjectable(m) && isVisibleTo(m, reader));
  // Contradiction surface: a bounded, deterministic code read — no model call.
  // Decide authority before any channel narrows the rows by rank or budget.
  // A unique declaration in this repo is one target across topic scopes.
  const conflict = new Map<Memory, Memory>();
  if (opts.conflictCheck && opts.repoDir) {
    const byRef = new Map<string, Memory[]>();
    for (const m of kept) {
      if (!m.ref || !m.claim || !m.klass) continue;
      const group = byRef.get(m.ref);
      if (group) group.push(m);
      else byRef.set(m.ref, [m]);
    }
    for (const [ref, group] of byRef) {
      const fact = findConstant(opts.repoDir, ref);
      if (!fact) continue;
      const disputed = group.length > 1 && disputedSpecs(group);
      for (const m of group) {
        if (disputed && m.klass === "spec") {
          // A lone quote could still tell the model to commit the old value.
          // Withhold it only on this render, leaving the stored row intact.
          conflict.set(m, {
            ...m,
            original: undefined,
            content: `CONFLICT (${ref}). Multiple user specifications may conflict. Action: ask the user which value applies before recommending a value or editing ${ref}. Do not choose a value until confirmed.`,
          });
        } else if (m.claim && valuesAgree(m.claim, fact.value) === false) {
          conflict.set(m, { ...m, content: conflictLine(m, fact) });
        }
      }
    }
  }
  // Verified tier: the same certificatesFor every channel already shared,
  // composed over the conflict copies here once — a site that renders a copied
  // row can no longer mis-key the map and drop the vouch.
  const verified = certificatesFor(
    kept,
    opts.repoDir,
    (m) => conflict.get(m) ?? m,
  );
  return { rows: kept, conflict, verified };
}
