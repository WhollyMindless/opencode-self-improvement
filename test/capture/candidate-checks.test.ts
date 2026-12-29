// The order of the pre-gate checks and what each one is allowed to read. The
// evidence lines themselves are pinned end to end by the capture banks beside
// this file.
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  checkCandidate,
  checkCitations,
} from "../../src/runtime/candidate-checks.ts";
import { withTempStore } from "../helpers/temp-store.ts";

const fixture = withTempStore({ prefix: "osi-checks-" });

const FIX = "Fixed the total; verified with `bun test cart.test.ts` passing.";
const row = (fields: object) => ({
  type: "decision",
  scope: "cart",
  content: FIX,
  ...fields,
});

/** A tree that states everything, and counts how often it is asked. */
function statesAll(repoDir?: string) {
  let asked = 0;
  return {
    repoDir,
    states: (content: string) => {
      asked++;
      return {
        reason: "in_tracked_file" as const,
        where: "README.md",
        matched: content,
      };
    },
    asked: () => asked,
  };
}

function repoWithVat(): string {
  const repo = join(fixture.root, "repo");
  mkdirSync(repo);
  writeFileSync(join(repo, "config.ts"), "export const VAT_BPS = 2150;\n");
  return repo;
}

test("an unverified fix is refused as one, before the tree is read", () => {
  const tree = statesAll();
  expect(checkCandidate(row({}), tree, new Set())).toMatchObject({
    refusal: { event: "auto_capture_fix_claim" },
  });
  expect(tree.asked()).toBe(0);
});

test("a passing command or a disabled rule moves on to the next check", () => {
  for (const passed of [new Set(["bun test cart.test.ts"]), undefined])
    expect(checkCandidate(row({}), statesAll(), passed)).toMatchObject({
      refusal: { event: "auto_capture_restatable" },
    });
});

test("a restatement is refused before its number is compared", () => {
  const content = "VAT_BPS = 2475 for every order.";
  expect(
    checkCandidate(row({ content }), statesAll(repoWithVat()), undefined),
  ).toMatchObject({ refusal: { event: "auto_capture_restatable" } });
});

test("citations are counted by kind and uncited rows are kept", () => {
  const rows = [
    row({ type: "blocker", failure: "Bun  Test" }),
    row({ type: "blocker", failure: "tsc" }),
    row({ type: "learning", finding: "TypeError: x" }),
    row({ type: "learning", finding: null }),
    row({}),
  ];
  const cited = checkCitations(rows, {
    failureCitations: new Set(["bun test"]),
    findingCitations: new Set(["TypeError: x"]),
  });
  expect(cited.kept).toEqual([rows[0], rows[2], rows[4]]);
  expect(cited.lessons).toEqual({ kept: 1, refused: 1 });
  expect(cited.findings).toEqual({ kept: 1, refused: 1 });
});
