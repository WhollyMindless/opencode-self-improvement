/** Auto-capture provenance, shared by capture and retrieval. */
export const AUTO_CAPTURE_TAG = "auto-capture";

/**
 * the working tree already states this fact, so the next session can read
 * it there. Legacy: capture wrote this tag when its availability check
 * tagged restatements instead of refusing them; refusal is the policy now
 * (docs/adr/0009), so nothing writes it and it survives only on rows stored
 * while tagging shipped.
 *
 * Retrieval sorts these rows last within their score band: a restatement is
 * the first thing to give up budget when the block is full, and the last
 * thing worth a slot when it is not. The demotion stays for the legacy rows:
 * a stored row is kept, and a wrong tag costs only a slot.
 */
export const RESTATABLE_TAG = "restatable";

/**
 * a capture candidate whose numeric claim was CHECKED against the working
 * tree and agreed. Absent on every other row, which is what makes the injected
 * `[unverified]` marker mean something rather than decorate everything.
 */
export const CODE_CHECKED_TAG = "code-checked";

// The legacy init stamp: a `context` row written by an older release's
// `/repo-init`. It is plugin bookkeeping that the stamp file replaced, so it is
// never a fact for a model to read. `src/init/stamp.ts` retires a row once its
// audit line confirms the migration; the tag keeps every other row — including
// one whose audit line is gone, which migration cannot reach — out of the
// prompt.
export const INIT_STAMP_TAG = "init-stamp";

/**
 * The user stated this — recorded at the explicit `memory_remember` boundary
 * (#847). Distinct from the capture-only `user-guided` tag: that one is minted
 * by the capture runtime after a substring check against the transcript, and
 * tool input is reserved against it. This one is the agent's attestation, on
 * the explicit save channel, that the prose relays a user request. It grants
 * first-try save (the ambiguity rule exempts it) and protection: only another
 * user-stated write may retire it, and `memory_update`/`memory_forget` refuse
 * it. Like every provenance tag it is never rendered into the injected line,
 * so a user-stated memory costs no extra prompt space.
 */
export const USER_STATED_TAG = "user-stated";

// The public write boundaries reserve this same tag.
export { USER_GUIDED_TAG } from "./guidance.ts";
