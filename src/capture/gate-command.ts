// Inspect the invocation and its options. A runner named in an argument
// or a path being read cannot attest a gate result.
const PACKAGE_RUNNER = /^(?:bunx?|npm|npx|pnpm|yarn|deno)$/;
const RUN_OPTION =
  /^(?:--(?:yes|no-install|silent|bun|recursive|(?:filter|workspace|dir|prefix|cwd)=.+)|-[ysr])$/;
const WORKSPACE = /^(?:--(?:filter|workspace|dir|prefix|cwd)|-[CFw])$/;
const INFO =
  /^(?:--help|-h|--version|--showConfig|--list|--listFilesOnly|--collect-only|--co|--fixtures|--fixtures-per-test|--print-config|--init)$/;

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
    if (head === "go" && words.some((w) => /^-list(?:$|=)/.test(w)))
      return null;
    if (head === "make" && words[i] === "lint") return "lint";
    return words[i] === "test" ? "test" : null;
  }
  if (/^python(?:[23](?:\.\d+)?)?$/.test(head) && words[i] === "-m")
    return words[i + 1] === "pytest" ? "test" : null;
  if ((head === "uv" || head === "poetry") && words[i] === "run") {
    i++;
    if (words[i] === "--frozen") i++;
    if (words[i] === "python" && words[i + 1] === "-m") i += 2;
    return words[i] === "pytest" ? "test" : null;
  }
  if (head === "node" && /(?:^|\/)vitest\/vitest\.mjs$/.test(words[i] ?? ""))
    return "vitest";

  let runner = head;
  if (PACKAGE_RUNNER.test(head)) {
    while (i < words.length) {
      if (
        WORKSPACE.test(words[i]) ||
        (head === "yarn" && words[i] === "workspace")
      )
        i += 2;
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
  if (runner === "golangci-lint" && words[i] === "version") return null;
  if (/^(?:eslint|stylelint|oxlint)$/.test(runner) && words[i] === "-v")
    return null;
  if (runner === "vitest")
    return ["list", "help", "-v"].includes(words[i]) ? null : "vitest";
  if (runner === "playwright" || runner === "@playwright/test")
    return !words[i] || words[i] === "test" ? "playwright" : null;
  if (runner === "turbo" && words[i] === "run" && words[i + 1] === "lint")
    return "lint";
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

export function gateFamilies(cmd: string, status: "PASS" | "FAIL"): string[] {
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
    .replace(/>\|/g, ">")
    .replace(/&&\s*\n/g, "&& ")
    .trimEnd();
  if (
    line.includes("|") ||
    line.includes("<<") ||
    /(?<![&<>])&(?![&>])/.test(line)
  )
    return [];
  const last = line.split(/[;\n]+/).findLast((part) => part.trim());
  if (!last) return [];

  // Success proves every && stage ran. Failure cannot identify the stage
  // that failed, and later runners may never have started.
  const stages = last.split("&&");
  if (stages.length > 1 && status === "FAIL") return [];
  const families: string[] = [];
  for (const stage of stages) {
    const family = invocation(stage);
    if (family && !families.includes(family)) families.push(family);
  }
  return families;
}
