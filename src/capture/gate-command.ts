// The ledger stores one family per shell result. Only inspect an invocation
// and its runner-specific options. Never search arbitrary arguments for a gate.
const PACKAGE_RUNNER = /^(?:bunx?|npm|npx|pnpm|yarn|deno)$/;
const RUN_OPTION =
  /^(?:--(?:yes|no-install|silent|bun|filter=.+|workspace=.+)|-[ys])$/;
const INFO =
  /^(?:--help|-h|--version|--showConfig|--list|--listFilesOnly|--collect-only)$/;

function invocation(segment: string): string | null {
  const words = segment
    .trim()
    .replace(/^\(\s*|\)$/g, "")
    .split(/\s+/);
  let i = 0;
  // Skip only known prefixes, stopping at the first actual command.
  while (i < words.length) {
    const word = words[i];
    if (/^[A-Za-z_]\w*=/.test(word) || /^(?:time|sudo|cross-env)$/.test(word))
      i++;
    else if (word === "env") {
      i++;
      while (words[i] === "-u") i += 2;
    } else if (word === "timeout" && /^\d+[smhd]?$/.test(words[i + 1] ?? ""))
      i += 2;
    else break;
  }
  const head = words[i++]
    ?.split(/[\\/]/)
    .pop()
    ?.replace(/\.(exe|cmd)$/, "");
  if (!head || words.slice(i).some((arg) => INFO.test(arg))) return null;
  if (head === "go" || head === "make") {
    if (head === "make" && words[i] === "lint") return "lint";
    return words[i] === "test" ? "test" : null;
  }
  if (/^python(?:[23](?:\.\d+)?)?$/.test(head) && words[i] === "-m")
    return words[i + 1] === "pytest" ? "test" : null;
  if (head === "uv" || head === "poetry")
    return words[i] === "run" && words[i + 1] === "pytest" ? "test" : null;

  let runner = head;
  if (PACKAGE_RUNNER.test(head)) {
    while (i < words.length) {
      if (words[i] === "--filter" || words[i] === "--workspace") i += 2;
      else if (RUN_OPTION.test(words[i])) i++;
      else break;
    }
    if (/^(?:run|exec|dlx|x)$/.test(words[i] ?? "")) i++;
    while (RUN_OPTION.test(words[i] ?? "")) i++;
    if (words[i] === "--") i++;
    runner = (words[i++] ?? "").replace(/@[^@/]+$/, "");
    if (/^test(?:$|[:-])/.test(runner)) return "test";
  }
  if (runner === "pytest" || runner === "py.test") return "test";
  if (runner === "vitest")
    return ["list", "help", "-v"].includes(words[i]) ? null : "vitest";
  if (runner === "playwright" || runner === "@playwright/test")
    return !words[i] || words[i] === "test" ? "playwright" : null;
  if (/^(?:@biomejs\/biome|biome|next)$/.test(runner) && words[i] === "lint")
    return "lint";
  if (
    /^(?:lint|eslint|stylelint|pylint|oxlint|golangci-lint)(?:$|:)/.test(runner)
  )
    return "lint";
  if (/^(?:tsc|vue-tsc|build:source)$/.test(runner))
    return words[i] === "-v" ? null : "tsc";
  return null;
}

export function gateCmd(cmd: string, status?: "PASS" | "FAIL"): string | null {
  // Fold quoted arguments before looking for control operators. Ambiguous
  // results (fallbacks, pipelines, background jobs) stay ordinary shell calls.
  const line = cmd
    .replace(/\\\r?\n/g, "")
    .replace(/"(?:[^"\\]|\\.)*"|'[^']*'|\\[\s;&|#]/gs, (s) =>
      s.startsWith("\\")
        ? "_"
        : s.slice(1, -1).replace(/[\s;&|#<>]/g, "_") || "_",
    )
    .replace(/(^|\s)#.*/g, "$1")
    .replace(/&&\s*\n/g, "&& ")
    .trimEnd();
  if (
    line.includes("|") ||
    line.includes("<<") ||
    /(?<![&<>])&(?![&>])/.test(line)
  )
    return null;
  const last = line.split(/[;\n]+/).findLast((part) => part.trim());
  if (!last) return null;

  // Success proves every && stage ran. Failure cannot identify the stage
  // that failed, and later runners may never have started.
  const stages = last.split("&&");
  if (stages.length > 1 && status === "FAIL") return null;
  for (const stage of stages) {
    const family = invocation(stage);
    if (family) return family;
  }
  return null;
}
