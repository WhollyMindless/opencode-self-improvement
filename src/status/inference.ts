import { selectedModel } from "../telemetry/inference.ts";
import { type Reader, evidenceVisibleTo } from "../store/model/visibility.ts";

type Entry = { fields: Record<string, unknown>; time: number; harness: string };
const purposes = {
  idle: "turn-end",
  turn: "cadence",
  compaction: "compaction",
};
const outcomes = ["completed", "failed", "cancelled", "timed_out"] as const;
type Outcome = (typeof outcomes)[number] | "unknown";

// Only a trusted meter covering the entire store window can supply these.
// Session token snapshots, turns and raw HTTP hooks cannot identify the owner.
export interface InferenceOptions {
  reader?: Reader;
  sid?: string;
  // Retained evidence alone cannot enumerate every active harness.
  storeCoverageComplete?: boolean;
  // Keys are canonical harnessName values. Unknown keys invalidate the total.
  coverage?: ReadonlyMap<
    string,
    {
      from: number;
      to: number;
      unit: "sdk";
      complete: boolean;
      hostOnly: number;
      plugin: number;
    }
  >;
}

export function inferenceStats(
  entries: Entry[],
  from: number,
  to: number,
  options: InferenceOptions,
  harnesses: Iterable<string>,
) {
  const attempts = new Map<
    string,
    { time: number; outcome: Outcome; group: string; harness: string }
  >();
  for (const { fields: f, time, harness } of entries) {
    if (f.ev !== "inference" || typeof f.attempt !== "string" || !f.attempt)
      continue;
    const started = Number(f.started);
    if (
      !Number.isSafeInteger(started) ||
      started < from ||
      started > time ||
      time > to
    )
      continue;
    const terminal = outcomes.find((value) => value === f.outcome);
    if (!terminal && f.outcome !== "started") continue;
    const key = `${harness}\0${f.attempt}`;
    const previous = attempts.get(key);
    // Terminal receipts repeat their start data, so either write can survive
    // alone. Replayed starts never supersede answers, even across day files.
    if (
      previous &&
      (!terminal || (previous.outcome !== "unknown" && previous.time > time))
    )
      continue;
    const purpose =
      f.trigger === "idle" || f.trigger === "turn" || f.trigger === "compaction"
        ? purposes[f.trigger]
        : "unknown";
    const visible = evidenceVisibleTo(
      f,
      options.reader ?? { kind: "global-only" },
      options.sid,
    );
    const model = visible ? selectedModel(f.selected) : "private";
    attempts.set(key, {
      time,
      harness,
      outcome: terminal ?? "unknown",
      group: `${purpose} · ${model}`,
    });
  }

  const makeCounts = () => ({
    completed: 0,
    failed: 0,
    cancelled: 0,
    timed_out: 0,
    unknown: 0,
  });
  const counts = makeCounts();
  const groups = new Map<string, { total: number; outcomes: typeof counts }>();
  const byHarness = new Map<string, number>();
  for (const harness of harnesses) byHarness.set(harness, 0);
  for (const { outcome, group, harness } of attempts.values()) {
    counts[outcome]++;
    const entry = groups.get(group) ?? {
      total: 0,
      outcomes: makeCounts(),
    };
    entry.total++;
    entry.outcomes[outcome]++;
    groups.set(group, entry);
    byHarness.set(harness, (byHarness.get(harness) ?? 0) + 1);
  }
  let host = 0;
  for (const [name, plugin] of byHarness) {
    const c = options.coverage?.get(name);
    if (
      name === "unknown" ||
      !c ||
      c.complete !== true ||
      c.unit !== "sdk" ||
      c.from !== from ||
      c.to !== to ||
      c.plugin !== plugin ||
      !Number.isSafeInteger(c.hostOnly) ||
      c.hostOnly <= 0
    ) {
      host = 0;
      break;
    }
    host += c.hostOnly;
  }
  return {
    initiated: attempts.size,
    ...counts,
    breakdown: [...groups].sort(
      (a, b) => b[1].total - a[1].total || a[0].localeCompare(b[0]),
    ),
    overhead:
      host && Number.isSafeInteger(host) ? (attempts.size / host) * 100 : null,
  };
}

export function inferenceLines(s: ReturnType<typeof inferenceStats>): string[] {
  const ratio =
    s.overhead === null ? "unavailable" : `${s.overhead.toFixed(2)}%`;
  const lines = [
    s.initiated || s.overhead !== null
      ? `    plugin SDK calls: ${s.initiated} initiated / ${s.completed} completed / ${s.failed} failed / ${s.cancelled} cancelled / ${s.timed_out} timed out / ${s.unknown} unknown; request overhead ${ratio}`
      : "    plugin SDK calls: none observed; request overhead unavailable",
  ];
  if (s.breakdown.length)
    lines.push(
      "    purpose · selected provider/model: " +
        s.breakdown
          .slice(0, 10)
          .map(([name, { total, outcomes }]) => {
            const summary = Object.entries(outcomes)
              .filter(([, n]) => n > 0)
              .map(([key, n]) => `${n} ${key.replace("_", " ")}`)
              .join(", ");
            return `${name} × ${total} (${summary})`;
          })
          .join(", ") +
        (s.breakdown.length > 10
          ? ` (+${s.breakdown.length - 10} more groups)`
          : ""),
    );
  return lines;
}
