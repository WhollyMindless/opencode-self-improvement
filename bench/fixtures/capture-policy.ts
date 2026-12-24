// Replay as a test on the revision in docs/internals/capture-policy.md.
import { expect, test } from "bun:test";
import { summarizeHarnessActivity } from "../../src/status/harness-stats.ts";
import { captureCost, captureLagLines } from "../../src/status/metrics.ts";
import { loadAll } from "../../src/store/files/load.ts";
import { isInjectable } from "../../src/store/model/predicates.ts";
import { loadPlugin } from "../../test/harness.ts";
import { ev, readEvidenceLog } from "../../test/helpers/logfmt.ts";
import { withTempStore } from "../../test/helpers/temp-store.ts";
import { waitFor } from "../../test/helpers/wait-for.ts";

const store = withTempStore();
const a = {
  type: "context",
  scope: "batch",
  content: "The nightly archive job keeps fourteen days of tarballs.",
  status: "settled",
};
const b = {
  type: "context",
  scope: "api",
  content: "The staging API rate limit is 120 requests per minute per key.",
  status: "settled",
};
const messages = [
  {
    role: "user",
    content: `Archive handoff. ${a.content} Keep this information for the next operator who investigates missing backups. We checked the archive retention settings with the team during the batch migration.`,
  },
];
const lines = (name: string) => ev(readEvidenceLog(), name);
const retained = async () =>
  (await loadAll())
    .filter((row) => isInjectable(row) && row.tags?.includes("auto-capture"))
    .map((row) => row.content)
    .sort();

for (const arm of [
  "repeat",
  "delta",
  "extra",
  "delta-extra",
  "delta-miss",
  "miss-no-compact",
  "delta-miss-no-compact",
  "join",
  "timeout",
]) {
  test(arm, async () => {
    const delta = arm.startsWith("delta");
    const extra = arm.endsWith("extra");
    const noCompact = arm.endsWith("-no-compact");
    const missed = arm === "delta-miss" || noCompact;
    const timeout = arm === "timeout";
    const shutdown = arm === "join" || timeout;
    const sessionID = `ses-${arm}`;
    const plugin = await loadPlugin(store.root, {
      captureModel: "fixture/reader",
      captureDelta: delta,
      ...(timeout ? { captureRequestTimeoutMs: 1000 } : {}),
    });
    const { context, events, generate } = plugin.capture;
    const end = () =>
      events.push({ type: "session.execution.succeeded", data: { sessionID } });
    const answer = Promise.withResolvers<void>();
    try {
      await plugin["tool.execute.after"](
        { tool: "read", sessionID, callID: "C1", args: { filePath: "x.ts" } },
        { title: "read", output: "content", metadata: {} },
      );
      context.messages = messages;
      generate.response = JSON.stringify(missed ? [] : [a]);
      if (shutdown) generate.park = answer.promise;
      end();
      if (shutdown) {
        await waitFor(() => generate.calls.length === 1);
      } else {
        await waitFor(() => lines("auto_capture_finish").length === 1);
        expect(await retained()).toEqual(missed ? [] : [a.content]);
        end();
        await waitFor(() =>
          lines("auto_capture_seen").some((r) => r.discard === "cooldown"),
        );
        if (noCompact) generate.response = JSON.stringify([a]);
        for (let input = 1; input <= 5; input++) {
          events.push({
            type: "session.usage.updated",
            data: { sessionID, tokens: { input, output: 1 } },
          });
        }
        await waitFor(() =>
          delta
            ? lines("auto_capture_skipped").some(
                (r) =>
                  r.trigger === "turn" && r.reason === "transcript_too_thin",
              )
            : lines("auto_capture_finish").length === 2,
        );
        expect(await retained()).toEqual(missed && delta ? [] : [a.content]);
        if (!noCompact) {
          generate.response = JSON.stringify(extra ? [a, b] : [a]);
          await plugin.sessionHooks.compaction({
            sessionID,
            system: [],
            messages: extra
              ? [...messages, { role: "user", content: b.content }]
              : messages,
          });
          await waitFor(() =>
            lines("auto_capture_finish").some(
              (r) => r.trigger === "compaction",
            ),
          );
        }
      }
    } finally {
      const cleanup = Promise.resolve(plugin.cleanup());
      try {
        if (arm === "join") {
          // Let cleanup run through the next tick while the SDK is parked.
          const pending = await Promise.race([
            cleanup.then(() => false),
            Bun.sleep(0).then(() => true),
          ]);
          expect(pending).toBe(true);
        }
      } finally {
        if (!timeout) answer.resolve();
        await cleanup;
        answer.resolve();
      }
    }
    const facts =
      timeout || (noCompact && delta)
        ? []
        : extra
          ? [a.content, b.content]
          : [a.content];
    const rows = await retained();
    expect(rows).toEqual(facts.sort());
    const triggers = ["idle"];
    if (!shutdown && !delta) triggers.push("turn");
    if (!shutdown && !noCompact) triggers.push("compaction");
    const sdk = lines("inference");
    const starts = sdk.filter((r) => r.outcome === "started");
    expect(starts.map((r) => r.trigger)).toEqual(triggers);
    expect(generate.calls).toHaveLength(starts.length);
    const evidence = await captureLagLines();
    const stats = summarizeHarnessActivity(evidence, []);
    expect(stats.total).toMatchObject({
      inference: {
        initiated: starts.length,
        completed: timeout ? 0 : starts.length,
        timed_out: Number(timeout),
        overhead: null,
      },
    });
    const cost = captureCost(evidence);
    expect(cost.calls).toBe(timeout ? 0 : starts.length);
    const elapsed = starts.map((start, i) => {
      expect(start).toMatchObject({
        harness: "opencode",
        selected: "fixture/reader",
      });
      const call = generate.calls[i];
      expect(call.model).toEqual({ providerID: "fixture", id: "reader" });
      expect(call.prompt).toContain(messages[0].content);
      expect(call.prompt.includes(b.content)).toBe(
        extra && start.trigger === "compaction",
      );
      const terminal = sdk.find(
        (r) => r.attempt === start.attempt && r.outcome !== "started",
      );
      expect(terminal?.outcome).toBe(timeout ? "timed_out" : "completed");
      return Date.parse(String(terminal?.ts)) - Number(start.started);
    });
    console.log(arm, {
      triggers,
      retained: rows.length,
      cost: cost.calls ? cost : null,
      elapsed,
    });
  });
}
