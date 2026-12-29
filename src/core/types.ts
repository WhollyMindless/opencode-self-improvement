// Tool schemas and capture share these enums without importing the plugin
// entry point. The prompt and candidate parser must agree on valid types.
export const TYPES = [
  "decision",
  "learning",
  "preference",
  "blocker",
  "context",
  "pattern",
] as const;
export const STATUSES = ["open", "settled"] as const;
