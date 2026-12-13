// The generateOverrides knob's shape and parse, shared by the two places
// that read it: the lifecycle (which registers the http.request wire
// rewrite when a valid lock exists) and the capture route (which rides
// session.generate only for a valid lock — an absent or malformed knob
// leaves the bounded generate.text arm).
//
// The sampling lock an explicit `generateOverrides` knob restores on the
// wire for the unset-captureModel route: only the fields the mechanism
// writes are accepted, so the knob can never carry a field that silently
// does nothing. There is deliberately NO providerID scope: capture inherits
// the session's model, and a provider filter would skip the lock for every
// provider the session does not name.
export interface GenerateSampling {
  temperature?: number;
  // Wire names verbatim: the host's protocol lowering keeps only typed
  // generation settings, and the thinking knob that survives is snake_case
  // `reasoning_effort` (e.g. "none") — a camelCase or invented field name
  // would never reach the wire.
  reasoning_effort?: string;
}

/**
 * undefined = knob absent; malformed = present but the shape the mechanism
 * merges cannot be read, or carries no lock field to merge; lock = the
 * sampling to rewrite with. The knob is `{ options: { temperature?,
 * reasoning_effort? } }`; providerID is not part of it (see the
 * GenerateSampling comment above).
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
