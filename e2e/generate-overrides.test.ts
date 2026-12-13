// BDD: the generateOverrides wire rewrite as a user of the REAL host
// experiences it.
//
// Why this file exists. The adapter unit tests pin the http.request hook's
// contract against fakes; only the real host proves the three things the
// mechanism exists for: the session emits the hook for its capture call with
// kind "generate", the rebuilt Request reaches the wire with the locked
// sampling, and the blast radius stops at generate — a primary turn in the
// same session keeps whatever sampling the host gave it.
//
// The observation is the wire itself: the fake provider logs every request
// body it receives (the /__requests endpoint), so the assertions read
// temperature and reasoning_effort off the bytes that left the plugin, not
// off a fake. On this host the capture call rides the session's agent
// pipeline — agent system prompt, the tool surface, and the transcript with
// the extractor prompt appended last — so the capture request is identified
// by that last message, and the primary turn by the user's own prompt.
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import {
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  type Fake,
  type Guest,
  loadFailure,
  makeGuest,
  REPO,
  startFake,
  turn,
} from "./support/harness.ts";

let fake: Fake;
const guests: Guest[] = [];
beforeAll(async () => {
  fake = await startFake();
});
afterEach(() => {
  // KEEP=1 leaves guest dirs behind for debugging the evidence trail.
  if (process.env.KEEP) {
    for (const g of guests.splice(0)) console.log(`[keep] ${g.root}`);
    return;
  }
  for (const g of guests.splice(0))
    rmSync(g.root, { recursive: true, force: true });
});
afterAll(() => fake.stop());

/** The knob under test, in the shape a user writes in opencode.json. */
const LOCK = {
  generateOverrides: { options: { temperature: 0, reasoning_effort: "none" } },
};
const PROMPT =
  "E2E::gov the staging freeze lifts on Thursdays, unlike prod which never " +
  "freezes, so schedule the migration drill in the staging window";

/** A guest whose project is a real git repo, so the capture pass reaches its model call. */
function govGuest(): Guest {
  const g = makeGuest(fake, REPO, [], LOCK);
  writeFileSync(
    join(g.projDir, "README.md"),
    "# widget\n\nThe release checklist runs before the freeze window.\n",
  );
  const git = (...args: string[]) => {
    const p = Bun.spawnSync(["git", "-C", g.projDir, ...args], {
      stdout: "pipe",
      stderr: "pipe",
    });
    if (p.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${p.stderr}`);
  };
  git("init", "-q");
  git("add", ".");
  git(
    "-c",
    "user.email=e2e@example.invalid",
    "-c",
    "user.name=e2e",
    "commit",
    "-qm",
    "seed",
  );
  guests.push(g);
  return g;
}

function evidenceLines(g: Guest): string[] {
  const dir = join(g.memoryDir, "evidence");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".logfmt"))
    .flatMap((f) =>
      readFileSync(join(dir, f), "utf8").trim().split("\n").filter(Boolean),
    );
}

describe("generateOverrides wire rewrite on the real host", () => {
  // The turn-end event can fail to reach the plugin before `opencode run`
  // exits — the arrival loss e2e/capture.test.ts documents — so the turn
  // retries until the pass's own completion line is on file. The request log
  // is per-episode (turn() resets it), so what remains after the successful
  // attempt is exactly that attempt's wire.
  // @covers hook:session.http.request
  test("Scenario: the capture request leaves the wire locked and a primary turn keeps its sampling", async () => {
    const g = govGuest();
    fake.setSteps({
      "E2E::gov": [
        { content: "Noted: staging freezes lift Thursdays, prod never does." },
        { content: "[]" },
      ],
    });
    let ev: string[] = [];
    for (let attempt = 1; attempt <= 4; attempt++) {
      const run = await turn(fake, g, PROMPT);
      expect(loadFailure(run)).toBeUndefined();
      for (let i = 0; i < 40; i++) {
        ev = evidenceLines(g);
        if (ev.some((l) => l.includes("ev=capture_cost"))) break;
        await Bun.sleep(100);
      }
      if (ev.some((l) => l.includes("ev=capture_cost"))) break;
    }
    // A dead rewrite would still show up here as a pass that never started.
    expect(ev.some((l) => l.includes("ev=capture_cost"))).toBe(true);

    const reqs: any[] = await fake.requests();
    const lastMsg = (b: any) => String(b.messages?.at(-1)?.content ?? "");
    // The capture call: the extractor prompt's own opening line, appended
    // after the transcript. On this host it rides the agent pipeline, so it
    // carries the tool surface too — the mining prompt is what names it.
    const capture = reqs.find((b) =>
      lastMsg(b).includes("You mine one coding-agent session transcript"),
    );
    // The primary turn: the agent request whose last message is the user's
    // own prompt (the title call carries no tools and is excluded).
    const primary = reqs.find(
      (b) =>
        Array.isArray(b.tools) &&
        b.tools.length &&
        lastMsg(b).includes("E2E::gov"),
    );
    expect(capture).toBeDefined();
    expect(primary).toBeDefined();
    // The lock landed on the generate-kind capture request, verbatim.
    expect(capture.temperature).toBe(0);
    expect(capture.reasoning_effort).toBe("none");
    // And nowhere else: the primary turn in the same session rides the
    // host's own sampling — absent or default — never the lock.
    expect(primary.temperature).not.toBe(0);
    expect(primary.reasoning_effort).not.toBe("none");
  });
});
