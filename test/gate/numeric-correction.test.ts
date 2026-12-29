import { beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resetCaptureCursors } from "../../src/capture/policy.ts";
import { resetState } from "../../src/core/state.ts";
import {
  type GateContext,
  runWriteGate,
  type WriteCandidate,
} from "../../src/gate/gate.ts";
import { setRepoScope } from "../../src/identity/repokey.ts";
import { resetCaptureCooldowns, resetSessionModels } from "../../src/index.ts";
import { relevantKnowledge } from "../../src/recall/relevant.ts";
import * as storage from "../../src/store/files/append.ts";
import { loadAll } from "../../src/store/files/load.ts";
import { isInjectable } from "../../src/store/model/predicates.ts";
import { loadPlugin, withTempStore } from "../harness.ts";
import { readEvidenceLog } from "../helpers/logfmt.ts";
import { waitFor } from "../helpers/wait-for.ts";

const store = withTempStore();
const policy = (n: number) =>
  `HOLD_MINUTES is ${n} minutes from inspection start for every widget shipment, including weekends, public holidays, night shifts and partial deliveries.`;
const fact = (n: number) => ({
  type: "context" as const,
  scope: "warehouse",
  status: "settled" as const,
  content: policy(n),
  original: policy(n),
  ref: "HOLD_MINUTES",
  claim: String(n),
  klass: "spec" as const,
  files: ["warehouse.ts"],
});
let dir: string;
beforeEach(() => {
  resetState();
  resetCaptureCursors();
  resetCaptureCooldowns();
  resetSessionModels();
  setRepoScope(null);
  dir = join(store.root, "repo");
  mkdirSync(dir);
});
for (const [old, next, reported, history] of [
  [52, 37, "", true],
  [52, 37, ""],
  [37, 52, ""],
  [
    52,
    37,
    `The policy has changed. The obsolete manual incorrectly states that ${policy(37)}`,
  ],
  [
    52,
    37,
    `The next sentence is copied from the obsolete manual. ${policy(37)}`,
  ],
  [52, 37, `The draft says “${policy(37)}” The standing policy is unchanged.`],
] as const) {
  test(
    reported
      ? `quoted text cannot replace current guidance: ${reported.slice(0, 20)}`
      : `auto-capture supersedes a near-identical setting (${old} to ${next})${history ? " with prior turns" : ""}`,
    async () => {
      const p = await loadPlugin(dir, {
        autoCapture: true,
        captureModel: "fake/model",
      });
      try {
        await waitFor(() => p.capture.events.subscribeCalls === 2);
        for (const n of [old, next]) {
          const sid = `ses-hold-${n}`;
          const filePath = join(dir, "warehouse.ts");
          const output = `export const HOLD_MINUTES = ${n};`;
          writeFileSync(filePath, output);
          await p["tool.execute.after"](
            {
              tool: "read",
              sessionID: sid,
              callID: `read-${n}`,
              args: { filePath },
            },
            { output, metadata: {} },
          );
          p.capture.context.messages = [
            ...(history && n === next
              ? [
                  { role: "user" as const, content: policy(old) },
                  { role: "assistant" as const, content: "I checked." },
                ]
              : []),
            {
              role: "user",
              content:
                n === next && reported
                  ? reported
                  : (n === next ? "This policy has changed. " : "") +
                    "Please read warehouse.ts and confirm our current policy. " +
                    policy(n),
            },
            { role: "assistant", content: "I checked the current setting." },
          ];
          p.capture.generate.response = JSON.stringify([
            {
              ...fact(n),
              files: undefined,
              guided: true,
              claim: n === old ? String(n) : `${n} minutes`,
            },
          ]);
          p.capture.events.push({
            type: "session.execution.succeeded",
            data: { sessionID: sid },
          });
          await waitFor(
            () =>
              readEvidenceLog().some(
                (e) => e.ev === "auto_capture_finish" && e.session === sid,
              ),
            { message: `capture ${n}` },
          );
        }
        const rows = await loadAll();
        if (reported) {
          expect(rows.filter(isInjectable).map((r) => r.content)).toEqual([
            policy(old),
          ]);
          expect(readEvidenceLog().some((e) => e.ev === "merge_proposal")).toBe(
            true,
          );
          return;
        }
        expect(rows.filter(isInjectable).map((r) => r.content)).toEqual([
          policy(next),
        ]);
        const retired = rows.find((m) => m.content === policy(old));
        expect(retired?.reason).toBe("numeric_conflict");
        expect(retired?.superseded_by).toBe(
          rows.find((r) => r.content === policy(next))?.ts,
        );
        expect(readEvidenceLog().some((e) => e.ev === "merge_proposal")).toBe(
          false,
        );
        const block = await relevantKnowledge(
          "warehouse widget shipment inspection HOLD_MINUTES",
          5,
        );
        expect(block).toContain(policy(next));
        expect(block).not.toContain(policy(old));
      } finally {
        await p.cleanup();
      }
    },
  );
}

const tags = ["auto-capture", "user-guided"];
async function setup(prior: Partial<WriteCandidate> = {}, current = 37) {
  const repo = { key: "warehouse-repo", path: dir };
  const ctx: GateContext = {
    liveRoot: dir,
    explicitCorrection: true,
    reader: { kind: "repo", scope: repo },
    writeAt: { ok: true, scope: repo },
    hasEngagement: true,
    evidenceCalls: ["read"],
    hasGateCheck: false,
  };
  writeFileSync(
    join(dir, "warehouse.ts"),
    `export const HOLD_MINUTES = ${current};`,
  );
  await storage.appendMemory({
    ...fact(52),
    tags,
    repo: repo.key,
    repoPath: dir,
    ...prior,
  });
  return ctx;
}

const controls: [
  string,
  Partial<WriteCandidate>,
  Partial<WriteCandidate>,
  number?,
][] = [
  ["explicit save", { tags: [...tags, "user-stated"] }, {}],
  ["imported fact", { tags: [...tags, "import"] }, {}],
  ["open prior", { status: "open" }, {}],
  ["global destination", { repo: "global" }, {}],
  ["different checkout", { repoPath: "other" }, {}],
  ["unrelated file", {}, { files: ["other.ts"] }],
  ["unobserved prior", { files: undefined }, {}],
  ["inferred correction", {}, { tags: ["auto-capture"] }],
  ["unquoted correction", {}, { original: undefined }],
  ["different claim", {}, { claim: "15" }],
  ["open plan", {}, { status: "open" }],
  ["session-only correction", {}, { session: true }],
  ["quarantined correction", {}, { tags: [...tags, "quarantine"] }],
  ["delayed capture after a further change", {}, {}, 41],
];
for (const [name, prior, incoming, current] of controls) {
  test(`keeps overlap review for ${name}`, async () => {
    const ctx = await setup(prior, current);
    const result = await runWriteGate({ ...fact(37), tags, ...incoming }, ctx);
    expect(result.reason).toBe("superseded_overlap");
    expect((await loadAll()).map((m) => m.content)).toEqual([policy(52)]);
  });
}

for (const phrase of ["for tenant $1 is 15", "was $1", "is $1 or 15"]) {
  test(`a number near the setting is insufficient: ${phrase}`, async () => {
    const describe = (n: number) => {
      const content = policy(n).replace(/is (\d+)/, phrase);
      return { content, original: content };
    };
    const ctx = await setup(describe(52));
    expect(
      (await runWriteGate({ ...fact(37), tags, ...describe(37) }, ctx)).reason,
    ).toBe("superseded_overlap");
    expect((await loadAll())[0]?.superseded_by).toBeUndefined();
  });
}

for (const folder of ["", "src"]) {
  test(`two declarations cannot confirm a correction (second in ${folder || "root"})`, async () => {
    const files = ["warehouse.ts", join(folder, "other.ts")];
    const ctx = await setup({ files }, 52);
    if (folder) mkdirSync(join(dir, folder));
    writeFileSync(
      join(dir, folder, "other.ts"),
      "export const HOLD_MINUTES = 37;",
    );
    const result = await runWriteGate({ ...fact(37), tags, files }, ctx);
    expect(result.reason).toBe("superseded_overlap");
  });
}

test("a conflicting declaration at the deepest src level visible to recall blocks retirement", async () => {
  const ctx = await setup();
  const nested = join(dir, "src", "warehouse", "ops", "eu");
  mkdirSync(nested, { recursive: true });
  writeFileSync(
    join(nested, "warehouse.ts"),
    "export const HOLD_MINUTES = 52;",
  );
  const result = await runWriteGate({ ...fact(37), tags }, ctx);
  expect(result.reason).toBe("superseded_overlap");
});

test("a difference in the surrounding words still requires review", async () => {
  const ctx = await setup();
  const content = policy(37).replace(
    "public holidays, night shifts",
    "night shifts, public holidays",
  );
  const result = await runWriteGate(
    { ...fact(37), tags, content, original: content },
    ctx,
  );
  expect(result.reason).toBe("superseded_overlap");
});

test("a second rival without a numeric change still requires review", async () => {
  const ctx = await setup();
  await storage.appendMemory({
    ...fact(37),
    content: policy(37).replace("for every", "in every"),
    tags,
    repo: "warehouse-repo",
    repoPath: dir,
  });
  expect((await runWriteGate({ ...fact(37), tags }, ctx)).reason).toBe(
    "superseded_overlap",
  );
  expect((await loadAll()).filter(isInjectable)).toHaveLength(2);
});

test("a failed append leaves the previous setting active", async () => {
  const ctx = await setup();
  const append = spyOn(storage, "appendMemory").mockRejectedValueOnce(
    new Error("append failed"),
  );
  try {
    await expect(runWriteGate({ ...fact(37), tags }, ctx)).rejects.toThrow(
      "append failed",
    );
  } finally {
    append.mockRestore();
  }
  expect((await loadAll()).filter(isInjectable).map((m) => m.content)).toEqual([
    policy(52),
  ]);
});
