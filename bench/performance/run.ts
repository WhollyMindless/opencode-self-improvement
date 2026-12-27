import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  openSync,
  closeSync,
  readFileSync,
  writeFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import { cpus, hostname } from "node:os";
import { join } from "node:path";
import {
  baseline,
  consistent,
  decide,
  floors,
  record,
  parseMode,
  summarize,
  type Batch,
  type Baseline,
  type Case,
  type Stats,
} from "./policy.ts";

const workers = {
  "bench/runners/write-caps.ts": ["write-limit", "scanner-limit"],
  "bench/runners/write-latency.ts": ["write"],
  "bench/runners/gate-outcome-latency.ts": ["rotation"],
  "bench/performance/store.ts": ["recall", "relevance", "supersede"],
} satisfies Record<string, Case[]>;
const growth = [
  "bench/runners/tokenizer-growth.ts",
  "bench/runners/redaction-growth.ts",
];
function git(...args: string[]) {
  return execFileSync("git", args, { encoding: "utf8" }).trim();
}
function cleanHead() {
  if (git("status", "--porcelain", "--untracked-files=normal"))
    throw new Error("Accept timings only from a clean checkout");
  return git("rev-parse", "HEAD");
}
function identity() {
  const hash = createHash("sha256");
  for (const file of [
    ...Object.keys(workers),
    ...growth,
    "bench/performance/policy.ts",
    "bench/performance/run.ts",
  ]) {
    hash.update(readFileSync(file, "utf8").replaceAll("\r\n", "\n"));
  }
  return [
    hostname(),
    process.platform,
    process.arch,
    cpus()[0]?.model,
    Bun.version,
    Bun.revision,
    hash.digest("hex"),
  ].join("/");
}
function run(file: string) {
  // Measure the default behavior even when a contributor has local overrides.
  const env = { ...process.env };
  for (const key of Object.keys(env))
    if (/^OPENCODE_MEMORY_/i.test(key)) delete env[key];
  const child = Bun.spawnSync(
    [process.execPath, "--no-env-file", file, "--samples"],
    {
      env,
      stderr: "inherit",
      timeout: 120_000,
      stdout: "pipe",
    },
  );
  if (child.exitedDueToTimeout)
    throw new Error(`${file} exceeded the 120 second limit`);
  if (!child.success)
    throw new Error(`${file} failed\n${child.stdout.toString()}`);
  return child.stdout.toString();
}
function report(name: Case, s: Stats, base?: Stats) {
  const ms = (x: number) => x.toFixed(3);
  let delta = "";
  if (base) {
    const d = s.median - base.median;
    delta = ` vs ${ms(base.median)} ms (${ms(d)} ms, ${((100 * d) / base.median).toFixed(1)}%)`;
  }
  console.log(
    `${name}: median ${ms(s.median)} ms, p95 ${ms(s.p95)} ms${delta}`,
  );
}

function main() {
  const mode = parseMode(process.argv.slice(2));
  const commit = mode.kind === "check" ? undefined : cleanHead();
  const id = identity();
  const path = join(
    git("rev-parse", "--path-format=absolute", "--git-common-dir"),
    "ocsi-performance-" +
      createHash("sha256").update(id).digest("hex").slice(0, 16) +
      ".json",
  );
  console.log("Local baseline", path);
  // Growth checks are independent of baseline validity and acceptance.
  for (const file of growth) console.log(run(file).trim());
  const raw = existsSync(path) ? readFileSync(path, "utf8") : undefined;
  if (mode.kind === "init" && raw !== undefined)
    throw new Error("Already initialized. Use --accept for one named case.");
  let saved: Baseline | undefined;
  try {
    saved = raw === undefined ? undefined : baseline.parse(JSON.parse(raw));
  } catch (error) {
    console.error("Invalid baseline", error);
    return 2;
  }
  if (saved && saved.identity !== id) {
    console.error(
      "Incompatible baseline for this machine, runtime or fixture.",
    );
    return 2;
  }
  if (!saved && mode.kind === "accept")
    throw new Error("Initialize before accepting a case");
  let inconclusive = false;
  let regression = false;
  const changes: Partial<Record<Case, Stats>> = {};
  for (const [file, group] of Object.entries(workers)) {
    const measure = (): Record<string, unknown> => JSON.parse(run(file));
    const first = measure();
    let second: Record<string, unknown> | undefined;
    for (const name of group) {
      const floor = floors[name];
      const ref = saved?.cases[name].at(-1);
      const base = ref?.stats;
      if (ref) console.log(name, "reference", ref.commit.slice(0, 10));
      const a = summarize(first[name], floor);
      if (mode.kind === "accept" && name !== mode.name) continue;
      report(name, a, base);
      const repeat = (): Batch => {
        second ??= measure();
        const b = summarize(second[name], floor);
        report(name, b, base);
        return b;
      };
      if (mode.kind !== "check") {
        const b = repeat();
        if (!consistent(a, b, floor)) {
          console.error(name, "inconclusive");
          inconclusive = true;
        } else
          changes[name] = {
            median: (a.median + b.median) / 2,
            p95: Math.max(a.p95, b.p95),
          };
      } else if (base) {
        const initial = decide(base, a, floor);
        const result =
          initial === "confirm" ? decide(base, a, floor, repeat()) : initial;
        console.log(name, result);
        regression ||= result === "regression";
        inconclusive ||= result === "inconclusive";
      }
    }
  }
  if (regression) return 1;
  if (mode.kind === "check" && !saved) {
    console.error(
      'No compatible baseline. If fixtures changed, initialize before changing plugin code. Run bun run test:performance --init --reason "initial reference" on a clean reference commit.',
    );
    return 2;
  }
  if (inconclusive) return 2;
  if (mode.kind === "check") return 0;
  if (!commit || cleanHead() !== commit || identity() !== id)
    throw new Error("Checkout changed during measurement");
  const next = record(saved, id, commit, mode, changes);
  const data = `${JSON.stringify(next, null, 2)}\n`;
  if (!saved) writeFileSync(path, data, { flag: "wx" });
  else {
    // Exclusive creation also serializes the comparison and replacement.
    const temp = `${path}.tmp`;
    const fd = openSync(temp, "wx");
    try {
      try {
        writeFileSync(fd, data);
      } finally {
        closeSync(fd);
      }
      if (readFileSync(path, "utf8") !== raw)
        throw new Error("Baseline changed during measurement");
      renameSync(temp, path);
    } catch (error) {
      // A successful rename releases the path for the next writer.
      rmSync(temp, { force: true });
      throw error;
    }
  }
  console.log("Recorded", Object.keys(changes).join(", "), commit, mode.reason);
  return 0;
}
process.exitCode = main();
