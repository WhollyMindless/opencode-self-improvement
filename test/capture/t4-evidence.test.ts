import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { captureSignalSince, offerEvidence } from "../../src/capture/policy.ts";
import {
  afterTool,
  callsFor,
  gateCmd,
  markTurn,
  onCompacting,
  writeEvidence,
} from "../../src/capture/triggers.ts";
import { evidenceDir } from "../../src/core/config/paths.ts";
import { parseLine } from "../../src/core/logfmt/format.ts";
import { readLines } from "../../src/core/logfmt/read.ts";
import { resetState, session, setCurrent } from "../../src/core/state.ts";
import { dateStr } from "../../src/core/time.ts";
import { readOutcomes } from "../../src/telemetry/ledger.ts";
import { droppedEvidenceWrites } from "../../src/telemetry/record.ts";
import { ev, readEvidenceLog } from "../helpers/logfmt.ts";
import { removeStore } from "../helpers/remove-store.ts";

let root: string;
let old: string | undefined;
beforeEach(() => {
  old = process.env.OPENCODE_MEMORY_DIR;
  root = mkdtempSync(join(tmpdir(), "osi-t4-"));
  process.env.OPENCODE_MEMORY_DIR = root;
  resetState();
});
afterEach(() => {
  resetState();
  if (old === undefined) delete process.env.OPENCODE_MEMORY_DIR;
  else process.env.OPENCODE_MEMORY_DIR = old;
  if (dirname(resolve(root)) !== resolve(tmpdir()))
    throw new Error("Unexpected fixture root");
  removeStore(root);
});
async function call(id: string, tool = "read", command = "", exitCode = 0) {
  setCurrent({ sessionID: "t4", callID: id, tool });
  await afterTool(
    { sessionID: "t4", callID: id, tool, args: { command } },
    { output: "content", metadata: { exitCode } },
  );
}
async function rows() {
  return (await readLines(join(evidenceDir(), `${dateStr()}.logfmt`)))
    .filter((line) => parseLine(line)?.ev === "t4_learning")
    .map((line) => ({ line, fields: parseLine(line)! }));
}
test("inspecting runner names cannot attest a test result", async () => {
  markTurn("t4");
  await call("missing", "shell", "cat vitest.config.ts", 1);
  const s = session("t4");
  expect(offerEvidence(s, 0).failures).toEqual([]);
  await call("config", "bash", "cat .eslintrc.json");
  await call("search", "shell", "rg 'vitest|playwright' src");
  await call("status", "bash", "git status -- playwright.config.ts");
  expect(s.calls.map((c) => c.status)).toEqual([
    "FAIL",
    "PASS",
    "PASS",
    "PASS",
  ]);
  expect(captureSignalSince(s, 0).why).toBe("newCommandPassed");
  expect(s.sawGateCheck).toBe(false);
  expect(ev(readEvidenceLog(), "gate_check")).toEqual([]);
  expect(await readOutcomes()).toEqual([]);
  expect(await rows()).toEqual([]);
});

test("only a later pass in the failed family clears the failure", async () => {
  markTurn("t4");
  const run = "pnpm vitest run";
  await call("failed", "bash", run, 1);
  await call("read", "bash", "cat vitest.config.ts");
  await call("version", "shell", "pnpm vitest --version");
  await call("redirect", "bash", "echo report >|vitest");
  await call("other", "shell", "bun run lint");
  const s = session("t4");
  expect(offerEvidence(s, 0).failures).toEqual([{ cmd: "vitest", arg: run }]);
  expect(captureSignalSince(s, 0).why).not.toBe("gateRecovered");
  expect(await rows()).toEqual([]);
  await call("rerun", "bash", run);
  expect((await readOutcomes()).map((o) => [o.cmd, o.outcome])).toEqual([
    ["vitest", "FAIL"],
    ["lint", "PASS"],
    ["vitest", "PASS"],
  ]);
  expect(offerEvidence(s, 0).failures).toEqual([]);
  expect(captureSignalSince(s, 0).why).toBe("gateRecovered");
  expect((await rows()).map((r) => r.fields.evidence_chain)).toEqual([
    "[failed,read,version,redirect,other,rerun]",
  ]);
});

test("a successful && chain proves a pass but a failure can precede the runner", async () => {
  markTurn("t4");
  await call("short", "bash", "rg -q missing vitest.config.ts && bun test", 1);
  const s = session("t4");
  expect(offerEvidence(s, 0).failures).toEqual([]);
  expect(await readOutcomes()).toEqual([]);
  await call("red", "bash", "bun test", 1);
  await call("green", "bash", "bun test && echo done");
  expect(captureSignalSince(s, 0).why).toBe("gateRecovered");
  expect(offerEvidence(s, 0).failures).toEqual([]);
  expect((await rows()).map((r) => r.fields.evidence_chain)).toEqual([
    "[red,green]",
  ]);
});

test.each(["bun test && bun run lint", "bun run lint && bun test"])(
  "one successful shell call clears both failures in %s",
  async (chain) => {
    markTurn("t4");
    await call("lint", "bash", "bun run lint", 1);
    await call("test", "bash", "bun test", 1);
    await call("fixtures", "shell", "pytest --fixtures");
    await call("inspect", "shell", "eslint --print-config src/index.ts");
    const s = session("t4");
    expect(offerEvidence(s, 0).failures.map((f) => f.cmd)).toEqual([
      "lint",
      "test",
    ]);
    expect(await rows()).toEqual([]);
    await call("both", "bash", chain);
    expect(offerEvidence(s, 0).failures).toEqual([]);
    expect(captureSignalSince(s, 0).why).toBe("gateRecovered");
    expect(s.calls).toHaveLength(5);
    expect((await rows()).map((r) => r.fields.gate)).toEqual(["bash:test"]);
  },
);

test("a gate family comes from the invocation, not its arguments", () => {
  for (const cmd of [
    "cat vitest",
    "ls src/tsc",
    "rg pytest",
    "echo bun test",
    "git grep 'go test'",
    "git status -- build:source",
    "echo 'cd . && vitest'",
    "pnpm why vitest",
    "bun run docs -- lint",
    "vitest.config.ts",
    "cat README.md # try this && vitest",
    "pnpm vitest run || cat vitest.config.ts",
    "cat vitest.config.ts || pnpm vitest run",
    "npx tsc --showConfig",
    "npx playwright test --list",
    "npx playwright install",
    "pnpm vitest --help",
    "bun test | tail -20",
    "bun test & echo started",
    "vitest -v",
    "eslint -v",
    "pytest --co -q",
    "go test -list . ./...",
    "python -m pytest --fixtures",
    "golangci-lint version",
    "tsc --init",
    "bun test; cat README.md",
    "npm run docs -- vitest",
    "rg 'timeout 60 bun test' .",
  ])
    expect(gateCmd(cmd)).toBeNull();
  for (const [cmd, family] of [
    ["cd app && CI=1 pnpm exec vitest run", "vitest"],
    ["npx playwright test", "playwright"],
    ["pnpm --filter app run lint", "lint"],
    ["npx --yes vitest@latest run", "vitest"],
    ["./node_modules/.bin/vitest run", "vitest"],
    ["bunx tsc --noEmit", "tsc"],
    ["npm run build:source", "tsc"],
    ["yarn lint:fix", "lint"],
    ["eslint src", "lint"],
    ["bun test vitest.config.test.ts", "test"],
    ["python -m pytest", "test"],
    ["pnpm run test:unit", "test"],
    ["py.test -q", "test"],
    ["(bun test)", "test"],
    ['"node_modules/.bin/vitest" run 2>&1', "vitest"],
    ["bunx biome lint src", "lint"],
    ["npx --no-install vitest run", "vitest"],
    ["pnpm --filter=app exec vitest run", "vitest"],
    ["npm run --silent lint", "lint"],
    ["npx @playwright/test test", "playwright"],
    ["bunx @biomejs/biome lint", "lint"],
    ["vitest run -t 'renders << literally'", "vitest"],
    [".\\node_modules\\.bin\\vitest.cmd run", "vitest"],
    ["pytest.exe", "test"],
    ["timeout 60 bun test", "test"],
    ["poetry run pytest", "test"],
    ["python3.12 -m pytest", "test"],
    ["env -u OTHER CI=1 \\\n bun test", "test"],
    ["bun run lint && bun test", "lint"],
    ["bun test &&\n echo done", "test"],
    ["vue-tsc --noEmit", "tsc"],
    ["make lint", "lint"],
    ["golangci-lint run", "lint"],
    ["pnpm --dir app vitest run", "vitest"],
    ["pnpm -F app lint", "lint"],
    ["npm --prefix app run lint", "lint"],
    ["yarn workspace app lint", "lint"],
    ["bun --cwd app run lint", "lint"],
    ["pytest -v", "test"],
    ["uv run --frozen pytest", "test"],
    ["uv run python -m pytest", "test"],
    ["npx turbo run lint", "lint"],
    ["node node_modules/vitest/vitest.mjs run", "vitest"],
    ["vitest run >|result.log", "vitest"],
  ] as const)
    expect(gateCmd(cmd)).toBe(family);
});

test("long recovery preserves old fix, chronological sample and full count", async () => {
  await call("failed", "bash", "vitest", 1);
  await call("old-edit", "edit");
  for (let i = 0; i < 400; i++)
    await call(`call_${String(i).padStart(20, "0")}`);
  expect(session("t4").pendingGate?.chain).toHaveLength(10);
  await call("passed", "bash", "vitest");
  const [row] = await rows();
  expect(Buffer.byteLength(row.line)).toBeLessThan(2048);
  expect(row.fields.evidence_chain_count).toBe("403");
  expect(row.fields.fix_ref).toBe("old-edit");
  expect(row.fields.evidence_chain).toBe(
    `[failed,old-edit,${Array.from({ length: 10 }, (_, i) => `call_${String(390 + i).padStart(20, "0")}`).join(",")},passed]`,
  );
  expect(writeEvidence("t4").evidenceCalls.slice(0, 3)).toEqual([
    "failed",
    "old-edit",
    "passed",
  ]);
  expect(callsFor("t4")).toHaveLength(403);
  expect(session("t4").pendingGate).toBeNull();
}, 30_000);
test("short chains retain all calls, latest write, and unrelated gate passes", async () => {
  await call("fail", "bash", "vitest", 1);
  await call("edit", "edit");
  await call("other", "bash", "lint");
  await call("write", "write");
  await call("pass", "bash", "vitest");
  const [row] = await rows();
  expect(row.fields.evidence_chain).toBe("[fail,edit,other,write,pass]");
  expect(row.fields.evidence_chain_count).toBe("5");
  expect(row.fields.fix_ref).toBe("write");
});
test("new failure replaces pending family and no edit falls back to PASS", async () => {
  await call("old", "bash", "vitest", 1);
  await call("old-fix", "edit");
  await call("new", "bash", "lint", 1);
  await call("unrelated", "bash", "vitest");
  expect(await rows()).toHaveLength(0);
  await call("pass", "bash", "lint");
  const [row] = await rows();
  expect(row.fields.evidence_chain).toBe("[new,unrelated,pass]");
  expect(row.fields.evidence_chain_count).toBe("3");
  expect(row.fields.fix_ref).toBe("pass");
});

test("an unwritable evidence log leaves gate recovery bookkeeping intact", async () => {
  mkdirSync(join(evidenceDir(), `${dateStr()}.logfmt`), { recursive: true });

  await call("fail", "bash", "vitest", 1);
  expect(session("t4").pendingGate?.call).toBe("fail");
  await call("fix", "edit");
  await call("pass", "bash", "vitest");

  expect(session("t4").pendingGate).toBeNull();
  expect(writeEvidence("t4")).toEqual({
    evidenceCalls: ["fail", "fix", "pass"],
    evidenceCallsCount: 3,
  });
  expect(droppedEvidenceWrites()).toMatchObject({
    dropped: 6,
    lastEvent: "t4_learning",
  });

  await onCompacting({ sessionID: "t4" });
  expect(session("t4").finalized).toBe(true);
  expect(droppedEvidenceWrites()).toMatchObject({
    dropped: 8,
    lastEvent: "session_convergence",
  });
});
