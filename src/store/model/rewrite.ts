import type { Memory } from "./memory.ts";

// A new row gets its own identity and storage location. A prose change
// cannot inherit the old quote, certificate or claims about the old text.
// Require a key even for optional values so adding a field forces a decision
// at each edit site without copying unrelated fields from the source row.
type EditKey = Exclude<
  keyof Memory,
  | "ts"
  | "file"
  | "index"
  | "superseded_by"
  | "reason"
  | "original"
  | "verify"
  | "ref"
  | "claim"
  | "klass"
>;

export type EditFields = { [K in EditKey]: Memory[K] };
