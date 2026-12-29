import { z } from "zod";

// Minimum material increase in milliseconds, in addition to the relative guard.
export const floors = {
  "write-limit": 0.25,
  "scanner-limit": 0.25,
  write: 2,
  rotation: 1,
  supersede: 1,
  recall: 0.25,
  relevance: 0.25,
};
export type Case = keyof typeof floors;
export const names = Object.keys(floors) as Case[];

const ms = z.number().positive();
const stats = z
  .object({ median: ms, p95: ms })
  .refine((s) => s.p95 >= s.median);
export type Stats = z.infer<typeof stats>;
// The last entry per case is active. Prior timings and their commits stay
// together in one local history, with no separate pointer to go stale.
const entry = z.object({
  date: z.string(),
  commit: z.string().min(1),
  reason: z.string().trim().min(1),
  stats,
});
export const baseline = z.object({
  identity: z.string(),
  cases: z.record(z.enum(names), z.array(entry).min(1)),
});
export type Baseline = z.infer<typeof baseline>;

export function record(
  saved: Baseline | undefined,
  identity: string,
  commit: string,
  mode: Exclude<ReturnType<typeof parseMode>, { kind: "check" }>,
  changes: Partial<Record<Case, Stats>>,
) {
  if (mode.kind === "init" ? saved !== undefined : saved?.identity !== identity)
    throw new Error("Expected a matching baseline only for --accept");
  const cases = { ...saved?.cases };
  for (const name of mode.kind === "init" ? names : [mode.name]) {
    cases[name] = [
      ...(cases[name] ?? []),
      entry.parse({
        date: new Date().toISOString(),
        commit,
        reason: mode.reason,
        stats: changes[name],
      }),
    ];
  }
  return baseline.parse({ identity, cases });
}

export function summarize(samples: unknown, floor: number) {
  const sorted = z
    .array(ms)
    .length(20)
    .parse(samples)
    .sort((a, b) => a - b);
  const middle = (v: number[]) => (v[9] + v[10]) / 2;
  const median = middle(sorted);
  const mad = middle(
    sorted.map((x) => Math.abs(x - median)).sort((a, b) => a - b),
  );
  return {
    median,
    p95: sorted[18],
    noisy: mad > Math.max(floor, median * 0.25),
  };
}
export type Batch = ReturnType<typeof summarize>;

export function consistent(a: Batch, b: Batch, floor: number) {
  return (
    !a.noisy &&
    !b.noisy &&
    Math.abs(a.median - b.median) <=
      Math.max(floor, Math.min(a.median, b.median) * 0.2)
  );
}

export function decide(base: Stats, a: Batch, floor: number, b?: Batch) {
  if (a.noisy) return "inconclusive";
  const slow = (x: Batch) =>
    x.median > base.median * 1.2 && x.median - base.median >= floor;
  if (!slow(a)) return a.median / base.median >= 1.1 ? "warning" : "pass";
  if (!b) return "confirm";
  return consistent(a, b, floor) && slow(b) ? "regression" : "inconclusive";
}

export function parseMode(args: string[]) {
  if (!args.length) return { kind: "check" } as const;
  const reason = args.at(-1)?.trim();
  if (args.at(-2) === "--reason" && reason && !reason.startsWith("--")) {
    if (args.length === 3 && args[0] === "--init")
      return { kind: "init", reason } as const;
    if (
      args.length === 4 &&
      args[0] === "--accept" &&
      names.includes(args[1] as Case)
    )
      return { kind: "accept", name: args[1] as Case, reason } as const;
  }
  throw new Error(
    "Usage: bun run test:performance [--init | --accept <case>] --reason <text>",
  );
}
