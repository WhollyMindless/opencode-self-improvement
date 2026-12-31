import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deletionsFile } from "../../src/core/config/paths.ts";
import { parseLine } from "../../src/core/logfmt/format.ts";
import { readLines } from "../../src/core/logfmt/read.ts";
import {
  resetSessionScopes,
  resolveRepo,
  setRepoScope,
} from "../../src/identity/repokey.ts";
import { resetCaptureCooldowns, resetSessionModels } from "../../src/index.ts";
import { appendMemory } from "../../src/store/files/append.ts";
import { deletionFields } from "../../src/store/files/deletions.ts";
import { loadAll } from "../../src/store/files/load.ts";
import { markSuperseded } from "../../src/store/files/supersede.ts";
import type { Memory } from "../../src/store/model/memory.ts";
import { isActive } from "../../src/store/model/predicates.ts";
import { startViewer } from "../../src/viewer/server.ts";
import { type LoadedPlugin, loadPlugin, withTempStore } from "../harness.ts";
import { readEvidenceLog } from "../helpers/logfmt.ts";
import { waitFor } from "../helpers/wait-for.ts";

const store = withTempStore({ prefix: "osi-update-reversal-" });
const scope = "dispatch";
const type = "context";
const source = "src/config.ts";
const declaration = "export const HOLD_MINUTES = 37;";
const wording = (value: number) =>
  `The HOLD_MINUTES constant for dispatch is ${value} minutes.`;
const ctx = (sessionID: string) => ({ sessionID, id: "round-trip" });

describe("active-ID correction and reversal", () => {
  let repo: string;
  let plugin: LoadedPlugin;
  const sid = "ses-dispatch";
  beforeEach(async () => {
    resetCaptureCooldowns();
    resetSessionModels();
    resetSessionScopes();
    setRepoScope(null);
    repo = join(store.root, "repo");
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(join(repo, source), declaration);
    plugin = await loadPlugin(repo, {
      autoCapture: true,
      captureModel: "fake/model",
    });
  });
  afterEach(async () => {
    await plugin.cleanup();
    resetSessionScopes();
    setRepoScope(null);
  });

  const rows = async () =>
    (await loadAll()).filter((row) => row.scope === scope);
  async function reverse(original: Memory) {
    const identity = resolveRepo(repo);
    const unrelated = await appendMemory({
      repo: identity.key,
      repoPath: identity.path,
      type,
      scope,
      content: "All winter coats need two labels before inspection.",
      status: "open",
    });
    const neighbor = (await rows()).find((row) => row.ts === unrelated);
    if (!neighbor) throw new Error("Missing unrelated row");
    let current = original;

    const replacements = [];
    const recalled: string[] = [];
    for (const value of [52, 37]) {
      const result = await plugin.tools.memory_update.execute(
        { type, scope, query: current.ts, content: wording(value) },
        ctx(sid),
      );
      expect(result.content).toContain("Updated");
      const all = await rows();
      expect(all.find((row) => row.ts === neighbor.ts)).toEqual(neighbor);
      const active = all.filter(
        (row) => isActive(row) && row.ts !== neighbor.ts,
      );
      expect(active).toHaveLength(1);
      const [next] = active;
      expect(next.content).toBe(wording(value));
      expect(next.files).toEqual(original.files);
      expect(next.kw).toEqual(original.kw);
      expect(next.repo).toEqual(original.repo);
      expect(next.repoPath).toEqual(original.repoPath);
      expect(next.status).toBe(original.status);
      expect(next.tags).toContain("auto-capture");
      expect(next.verify).toBeUndefined();
      expect(all.find((row) => row.ts === current.ts)?.superseded_by).toBe(
        next.ts,
      );
      expect(all.find((row) => row.ts === original.ts)?.verify).toBe(
        original.verify,
      );
      const recall = await plugin.tools.memory_recall.execute(
        { query: source },
        ctx(`fresh-${value}`),
      );
      expect(recall.content).toContain(next.content);
      expect(recall.content).not.toContain(current.content);
      expect(recall.content).not.toContain(neighbor.content);
      recalled.push(recall.content);

      replacements.push(next);
      current = next;
    }
    const promoted = readEvidenceLog().filter(
      (line) => line.ev === "write_promoted",
    );
    expect(promoted.map((line) => line.mem).slice(-2)).toEqual(
      replacements.map((row) => row.ts),
    );
    const evidence = await plugin.tools.memory_evidence.execute(
      { ev: "write_promoted" },
      ctx("audit"),
    );
    for (const row of replacements) expect(evidence.content).toContain(row.ts);

    expect(
      (await rows())
        .filter((row) => row.ts !== neighbor.ts)
        .map((row) => row.content),
    ).toEqual([wording(37), wording(52), wording(37)]);
    return { recalled, replacements };
  }

  test("changing the wording back does not reinstate a guided claim or the earlier quote", async () => {
    const identity = resolveRepo(repo);
    const claim = {
      ref: "HOLD_MINUTES",
      claim: "37",
      klass: "spec" as const,
      original: "Retain the dispatch hold for 37 minutes.",
    };
    const rowId = await appendMemory({
      repo: identity.key,
      repoPath: identity.path,
      type,
      scope,
      content: wording(37),
      issue: "DISPATCH-314",
      files: [source],
      kw: ["outbound"],
      status: "open",
      tags: ["auto-capture", "user-guided", "shipping"],
      ...claim,
    });
    const original = (await rows()).find((row) => row.ts === rowId);
    if (!original) throw new Error("Missing guided row");
    expect(original).toMatchObject(claim);
    const { replacements, recalled } = await reverse(original);
    expect((await rows()).find((row) => row.ts === rowId)).toMatchObject(claim);
    for (const row of replacements) {
      expect(row.issue).toBe("DISPATCH-314");
      expect(row.tags).toEqual(["auto-capture", "shipping"]);
      expect(row.original).toBeUndefined();
      expect(row.ref).toBeUndefined();
      expect(row.claim).toBeUndefined();
      expect(row.klass).toBeUndefined();
    }
    for (const line of recalled) expect(line).toContain("[unverified]");
  });

  async function captureChecked() {
    await plugin["tool.execute.after"](
      {
        tool: "read",
        sessionID: sid,
        callID: "read",
        args: { filePath: source },
      },
      { output: declaration, metadata: {} },
    );
    plugin.capture.context.messages = [
      {
        role: "user",
        content:
          "Check the dispatch hold policy. Look at the HOLD_MINUTES configuration in src/config.ts and confirm the actual declaration used by the warehouse. Compare it to the time the staging service waits before sending a shipment. Report exactly which file supplies the setting.",
      },
    ];
    plugin.capture.generate.response = JSON.stringify([
      { type, scope, content: wording(37), kw: ["outbound"], status: "open" },
    ]);
    plugin.capture.events.push({
      type: "session.execution.succeeded",
      data: { sessionID: sid },
    });
    let last = "none";
    await waitFor(
      () => {
        const events = readEvidenceLog().filter((line) => line.session === sid);
        last = String(events.at(-1)?.ev ?? "none");
        return events.some((line) => line.ev === "capture_lag");
      },
      {
        get message() {
          return `capture_lag for ${sid}, last event ${last}`;
        },
      },
    );

    const [original] = await rows();
    expect(original).toBeDefined();
    expect(original.content).toBe(wording(37));
    expect(original.verify).toMatch(/^certs\/numeric-/);
    expect(original.tags).toContain("code-checked");
    expect(original.files).toEqual([source]);
    expect(original.kw).toEqual(["outbound"]);
    return original;
  }

  for (const [scenario, activeTwin] of [
    ["retired twin", false],
    ["user-stated target after retired twin", false],
    ["active unchecked twin", true],
    ["restored target after active unchecked twin", true],
  ] as const) {
    test(`an exact restatement preserves the verified target: ${scenario}`, async () => {
      const original = await captureChecked();
      if (activeTwin) {
        await appendMemory({
          ...original,
          tags: ["auto-capture"],
          verify: undefined,
          sessionID: sid,
        });
      }
      let tags = original.tags;
      if (scenario === "user-stated target after retired twin")
        tags = [...(original.tags ?? []), "user-stated"];
      if (scenario === "restored target after active unchecked twin") {
        const audit = deletionFields(original);
        expect(audit.verify).toBe(original.verify);
        tags = audit.tags?.split(",");
        expect(tags).toEqual(["auto-capture"]);
      }
      const live = await appendMemory({ ...original, tags, sessionID: sid });
      expect(
        await markSuperseded(original.ts, {
          superseded_by: live,
          reason: activeTwin ? "update" : "drift",
        }),
      ).toBe(true);
      const before = await rows();
      expect(before.at(-1)?.ts).toBe(live);
      expect(before.at(-1)?.verify).toBe(original.verify);
      expect(before.filter(isActive)).toHaveLength(activeTwin ? 2 : 1);
      const result = await plugin.tools.memory_update.execute(
        { type, scope, query: live, content: original.content },
        ctx(sid),
      );
      expect(result.content).toContain("Duplicate ignored");
      expect(await rows()).toEqual(before);
    });
  }

  test("an existing verified survivor keeps its own verdict when duplicates fold", async () => {
    const original = await captureChecked();
    const other = await appendMemory({
      ...original,
      content: wording(52),
      verify: undefined,
      sessionID: sid,
    });
    const result = await plugin.tools.memory_update.execute(
      { type, scope, query: other, content: original.content },
      ctx(sid),
    );
    expect(result.content).toContain("was retired in its favor");
    expect((await rows()).filter(isActive)).toEqual([original]);
  });

  test("retry can retire the original after an unverified replacement landed", async () => {
    const original = await captureChecked();
    const replacement = await appendMemory({
      ...original,
      content: wording(52),
      tags: ["auto-capture"],
      verify: undefined,
      sessionID: sid,
    });
    const result = await plugin.tools.memory_update.execute(
      { type, scope, query: original.ts, content: wording(52) },
      ctx(sid),
    );
    expect(result.content).toContain("was retired in its favor");
    const all = await rows();
    expect(all).toHaveLength(2);
    expect(all.filter(isActive).map((row) => row.ts)).toEqual([replacement]);
    expect(all.find((row) => row.ts === original.ts)?.superseded_by).toBe(
      replacement,
    );
  });

  test("an exact restatement keeps the certificate but a keyword edit replaces the row", async () => {
    const original = await captureChecked();
    const args = { type, scope, query: original.ts, content: original.content };
    const unchanged = await plugin.tools.memory_update.execute(args, ctx(sid));
    expect(unchanged.content).toContain("Duplicate ignored");
    expect(await rows()).toEqual([original]);
    const changed = await plugin.tools.memory_update.execute(
      { ...args, kw: ["dispatch"] },
      ctx(sid),
    );
    expect(changed.content).toContain("Updated");
    const all = await rows();
    expect(all).toHaveLength(2);
    expect(all.find((row) => row.ts === original.ts)?.verify).toBe(
      original.verify,
    );
    const active = all.filter(isActive);
    expect(active).toHaveLength(1);
    expect(active[0].kw).toEqual(["dispatch"]);
    expect(active[0].verify).toBeUndefined();
    expect(active[0].tags).not.toContain("code-checked");
  });

  test("viewer edits cannot inherit or reassert a capture's code check on reversal", async () => {
    const original = await captureChecked();
    const viewer = await startViewer(0);
    try {
      let current = original;
      for (const value of [52, 37]) {
        // The form omits tags. On reversal, also try supplying the verdict
        // directly and packed into a comma-delimited tag.
        const response = await viewer.server.fetch(
          new Request(new URL("/api/edit", viewer.url), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              ts: current.ts,
              type,
              scope,
              content: wording(value),
              reason: "Correct dispatch hold",
              tags:
                value === 37
                  ? ["auto-capture", "code-checked", "shipping,code-checked"]
                  : undefined,
            }),
          }),
        );
        expect(response.status).toBe(200);
        const result = (await response.json()) as { superseded_by: string };
        const all = await rows();
        const active = all.filter(isActive);
        expect(active).toHaveLength(1);
        const [next] = active;
        expect(next.ts).toBe(result.superseded_by);
        expect(next.content).toBe(wording(value));
        expect(next.files).toEqual(original.files);
        expect(next.kw).toEqual(original.kw);
        expect(next.repo).toBe(original.repo);
        expect(next.repoPath).toBe(original.repoPath);
        expect(next.status).toBe(original.status);
        expect(next.verify).toBeUndefined();
        expect(next.tags).toEqual(
          value === 37 ? ["auto-capture", "shipping"] : ["auto-capture"],
        );
        expect(all.find((row) => row.ts === current.ts)?.superseded_by).toBe(
          next.ts,
        );
        const stored = all.find((row) => row.ts === original.ts);
        expect(stored?.verify).toBe(original.verify);
        expect(stored?.tags).toEqual(original.tags);
        const audit = (await readLines(deletionsFile())).map(parseLine).at(-1);
        expect(audit).toMatchObject({
          action: "edited",
          original_ts: current.ts,
          superseded_by: next.ts,
        });
        expect(audit?.verify).toBe(current.verify);
        const recall = await plugin.tools.memory_recall.execute(
          { query: source },
          ctx(`viewer-fresh-${value}`),
        );
        expect(recall.content).toContain(next.content);
        expect(recall.content).not.toContain(current.content);
        expect(recall.content).toContain("[unverified]");
        expect(recall.content).not.toContain("[code-checked]");
        current = next;
      }
    } finally {
      viewer.server.stop(true);
    }
  });

  test("a capture's code check cannot vouch for edited text or its later reversal", async () => {
    const original = await captureChecked();
    const { recalled, replacements } = await reverse(original);
    expect(recalled.filter((line) => line.includes("[code-checked]"))).toEqual(
      [],
    );
    for (const line of recalled) expect(line).toContain("[unverified]");
    for (const replacement of replacements)
      expect(replacement.tags).not.toContain("code-checked");
    expect(
      (await rows()).find((row) => row.ts === original.ts)?.tags,
    ).toContain("code-checked");
  });
});
