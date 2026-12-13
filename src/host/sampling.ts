// The generateOverrides knob's shape and parse — capture-generation POLICY,
// which lives in core so every adapter inherits the same decision. Two
// consumers read the parse, and they cannot drift because neither owns a
// copy: the opencode adapter's route and http.request hook (wire mechanics,
// which stay in the adapter) import the parse from here, and the runtime
// (configureAutoCapture) turns a valid lock into the semantic options block
// that rides every capture call.
//
// The knob is `{ generateOverrides: { options: { temperature?,
// reasoning_effort? } } }` — an approved, shipped config shape, kept as-is
// and translated here. Only the fields the mechanism merges are accepted,
// so the knob can never carry a field that silently does nothing. There is
// deliberately NO providerID scope: capture inherits the session's model,
// and a provider filter would skip the lock for every provider the session
// does not name.

/** The knob's parsed, wire-adjacent form — exactly what the wire merge takes. */
export interface GenerateSampling {
  temperature?: number;
  // Wire names verbatim: the host's protocol lowering keeps only typed
  // generation settings, and the thinking knob that survives is snake_case
  // `reasoning_effort` (e.g. "none") — a camelCase or invented field name
  // would never reach the wire.
  reasoning_effort?: string;
}

/**
 * Host-neutral capture-generation intent: semantic names, no wire fields.
 * Core derives this from the knob; each adapter maps it to its host's
 * vocabulary or ignores fields it cannot use (the opencode adapter's wire
 * work is its http.request hook, which merges the parsed knob directly —
 * this block is for hosts that take per-call generation options).
 */
export interface CaptureGenerateOptions {
  /** Sampling temperature intent; 0 is deterministic. */
  temp?: number;
  /**
   * Thinking intent. "off" disables it (the wire spelling varies —
   * opencode sends reasoning_effort "none"); the other literals are the
   * usual effort levels. The trailing string member keeps the knob's
   * accepted values representable — parse accepts any string, and dropping
   * an unknown one here would be the silent no-op this module exists to
   * prevent.
   */
  thinking?: "off" | "low" | "medium" | "high" | (string & {});
}

/**
 * undefined = knob absent; malformed = present but the shape the mechanism
 * merges cannot be read, or carries no lock field to merge; lock = the
 * sampling to rewrite with. The knob is `{ options: { temperature?,
 * reasoning_effort? } }`; providerID is not part of it (see the note above).
 */
export function parseGenerateSampling(
  options: Record<string, unknown> | undefined,
):
  | { kind: "absent" }
  | { kind: "malformed"; message: string }
  | { kind: "lock"; sampling: GenerateSampling } {
  const raw = options?.generateOverrides;
  if (raw === undefined) return { kind: "absent" };
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    return {
      kind: "malformed",
      message: "generateOverrides is not an object",
    };
  const fields = (raw as { options?: unknown }).options;
  if (typeof fields !== "object" || fields === null || Array.isArray(fields))
    return {
      kind: "malformed",
      message: "generateOverrides.options is not an object",
    };
  const sampling: GenerateSampling = {};
  const opts = fields as {
    temperature?: unknown;
    reasoning_effort?: unknown;
  };
  if (typeof opts.temperature === "number" && Number.isFinite(opts.temperature))
    sampling.temperature = opts.temperature;
  if (typeof opts.reasoning_effort === "string")
    sampling.reasoning_effort = opts.reasoning_effort;
  // Zero fields means the rewrite would merge nothing: a degenerate knob
  // gets the same warn-and-stay-off treatment as an unreadable one, and
  // the route stays on the bounded arm instead of paying session-context
  // for a lock that locks nothing.
  if (Object.keys(sampling).length === 0)
    return {
      kind: "malformed",
      message: "generateOverrides.options carries no lock fields",
    };
  return { kind: "lock", sampling };
}

/**
 * The knob -> semantic-options translation, the single place the two
 * vocabularies meet: wire `temperature` becomes `temp`, and the wire's
 * `reasoning_effort: "none"` becomes `thinking: "off"` (every other value
 * rides through — the effort levels share names across hosts, and an
 * unknown one is the user's to explain to their provider). Adapters that
 * consume the block map it to their own host's vocabulary from there.
 */
export function toCaptureGenerateOptions(
  sampling: GenerateSampling,
): CaptureGenerateOptions {
  const options: CaptureGenerateOptions = {};
  if (sampling.temperature !== undefined) options.temp = sampling.temperature;
  if (sampling.reasoning_effort !== undefined)
    options.thinking =
      sampling.reasoning_effort === "none" ? "off" : sampling.reasoning_effort;
  return options;
}
