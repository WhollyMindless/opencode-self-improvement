// Ten-second terminal demo for the README GIF.
//
// Scripted model turns, but a real OpenCode host, the real plugin, and a real
// isolated store. Nothing here reads or writes the developer's config. The
// rendered GIF must be labelled: scripted turns, real plugin/store, fake model.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  makeGuest,
  REPO,
  type Run,
  startFake,
  turn,
} from "../e2e/support/harness.ts";
import { parseLine } from "../src/core/logfmt/format.ts";

/** A scripted assistant tool_call step, as in e2e/store.test.ts. */
function call(id: string, tool: string, args: Record<string, unknown>) {
  return {
    tool_calls: [
      {
        id,
        type: "function",
        function: { name: tool, arguments: JSON.stringify(args) },
      },
    ],
  };
}

const MARK = "DEMO::";
const FACT = "we use bun, not npm - npm keeps breaking the lockfile";
const WRONG = "we use npm, not bun - bun keeps breaking the lockfile";

const pause = (ms: number) => Bun.sleep(ms);

function healthy(run: Run, phase: string): void {
  if (run.exit !== 0 || run.errors().length || run.stderr.trim()) {
    throw new Error(
      `${phase}: exit=${run.exit} errors=${run.errors().length} stderr=${run.stderr.trim()}`,
    );
  }
}

const fake = await startFake();
const guest = makeGuest(fake, REPO);

function checkActiveFact(expected: string) {
  const active = readdirSync(guest.memoryDir)
    .filter((file) => /^\d{4}-\d{2}-\d{2}\.logfmt$/.test(file))
    .flatMap((file) =>
      readFileSync(join(guest.memoryDir, file), "utf8").split("\n"),
    )
    .map(parseLine)
    .filter((row) => row && !row.superseded_by)
    .map((row) => row?.content);
  assert.deepEqual(active, [expected]);
}

try {
  await pause(600);

  // Monday: one durable decision, promoted through the real write gate.
  fake.setSteps({
    [`${MARK}add`]: [
      call("d1", "memory_remember", {
        type: "learning",
        scope: "tooling",
        content: FACT,
        kw: ["bun", "npm", "package manager", "lockfile"],
        status: "open",
      }),
      { content: "ADD-DONE" },
    ],
  });
  const add = await turn(fake, guest, `${MARK}add remember: ${FACT}`);
  healthy(add, "remember");
  checkActiveFact(FACT);
  console.log(`MONDAY   Remembered: ${FACT}`);
  await pause(1600);

  // Tuesday: a brand-new host process, same store, no prompt leak.
  fake.setSteps({
    [`${MARK}recall`]: [
      call("d2", "memory_recall", {
        query: "which package manager do we use?",
      }),
      { content: "RECALL-DONE" },
    ],
  });
  const recall = await turn(
    fake,
    guest,
    `${MARK}recall which package manager do we use?`,
  );
  healthy(recall, "recall");
  assert.ok(recall.outputs("memory_recall")[0]?.includes(FACT));
  console.log(`TUESDAY  Recalled: ${FACT}`);
  await pause(1600);

  // A wrong update supersedes the row and snapshots the day file first.
  fake.setSteps({
    [`${MARK}update`]: [
      call("d3", "memory_update", {
        type: "learning",
        scope: "tooling",
        content: WRONG,
        query: "we use bun",
      }),
      { content: "UPDATE-DONE" },
    ],
  });
  const update = await turn(fake, guest, `${MARK}update rewrite the fact`);
  healthy(update, "update");
  checkActiveFact(WRONG);
  console.log(`UPDATE   ${WRONG}`);
  await pause(1600);

  // This isolated store has no concurrent writers. Merge would keep the wrong update.
  // The append and the supersession can each take a snapshot. Only the
  // pre-append snapshot contains the original fact alone.
  const snapshots = join(guest.memoryDir, "snapshots");
  const snapshot = readdirSync(snapshots).find((file) => {
    if (!file.endsWith(".logfmt")) return false;
    const lines = readFileSync(join(snapshots, file), "utf8")
      .trim()
      .split("\n");
    return lines.length === 1 && parseLine(lines[0]!)?.content === FACT;
  });
  if (!snapshot) throw new Error("update did not leave a snapshot");
  fake.setSteps({
    [`${MARK}undo`]: [
      call("d4", "memory_undo", { snapshot, force: true }),
      { content: "UNDO-DONE" },
    ],
  });
  const undo = await turn(fake, guest, `${MARK}undo restore the fact`);
  healthy(undo, "undo");
  checkActiveFact(FACT);
  console.log(`UNDO     Restored and verified: ${FACT}`);
  await pause(1600);

  console.log(
    "         scripted model / real plugin / real store / no config reads",
  );
} finally {
  fake.stop();
}
