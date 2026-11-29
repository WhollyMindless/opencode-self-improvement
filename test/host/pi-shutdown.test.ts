import { expect, test } from "bun:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { setImmediate } from "node:timers/promises";
import { createPiMemory } from "../../src/adapters/pi/extension.ts";
import { loadAll } from "../../src/store/files/load.ts";
import { readEvidenceLog } from "../helpers/logfmt.ts";
import { withTempStore } from "../helpers/temp-store.ts";
import { checkpoint } from "../simulator/control.ts";

const store = withTempStore({ prefix: "osi-pi-shutdown-" });

test("Pi shutdown saves active and queued captures with completion receipts before returning", async () => {
  const callbacks = new Map<
    string,
    (event: any, ctx: ExtensionContext) => unknown
  >();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const facts = {
    active: "The nightly archive job keeps fourteen days of tarballs.",
    queued: "The staging importer accepts one hundred requests per minute.",
  };
  const generated: string[] = [];
  const context = (sid: string) =>
    ({
      cwd: store.root,
      sessionManager: { getSessionId: () => sid, getEntries: () => [] },
    }) as unknown as ExtensionContext;
  const emit = (name: string, sid: string, event: unknown = {}) =>
    Promise.resolve(callbacks.get(name)!(event, context(sid)));
  await createPiMemory({
    options: { autoCapture: true },
    capture(ctx) {
      const sid = ctx.sessionManager.getSessionId() as keyof typeof facts;
      return {
        model: { providerID: "fixture", id: "scripted" },
        messages: [
          {
            role: "user",
            content: `Remember this project fact: ${facts[sid]} We finished reviewing the archive and importer configuration, checked the deployment procedure, and confirmed that this operational constraint should be retained for future maintenance sessions.`,
          },
        ],
        async generateText() {
          generated.push(sid);
          if (sid === "active") {
            entered.resolve();
            await release.promise;
          }
          return JSON.stringify([
            {
              type: "context",
              scope: sid,
              content: facts[sid],
              status: "settled",
            },
          ]);
        },
      };
    },
  })({
    on: (name, handler) => {
      callbacks.set(name, handler);
      return () => {
        callbacks.delete(name);
      };
    },
    registerTool() {},
    registerCommand() {},
    sendMessage() {},
  });
  const turns: Promise<unknown>[] = [];
  let shutdown: Promise<unknown> | undefined;
  try {
    await emit("session_start", "active");
    for (const sid of Object.keys(facts))
      await emit("tool_result", sid, {
        toolName: "read",
        toolCallId: `${sid}-read`,
        input: {},
        content: [{ type: "text", text: "observed" }],
        isError: false,
      });
    turns.push(emit("agent_settled", "active", { aborted: false }));
    await checkpoint("active capture entered generation", entered.promise);
    // This callback publishes synchronously before waiting for its completion.
    turns.push(emit("agent_settled", "queued", { aborted: false }));
    let returned = false;
    shutdown = emit("session_shutdown", "active").then(() => {
      returned = true;
    });
    await setImmediate();
    expect(returned).toBe(false);
    expect(generated).toEqual(["active"]);
    release.resolve();
    await checkpoint("shutdown joined accepted captures", shutdown);
    // Observe the store at handler return, without awaiting the turn promises.
    const evidence = readEvidenceLog();
    expect((await loadAll()).map((row) => row.content).sort()).toEqual(
      Object.values(facts).sort(),
    );
    expect(
      evidence
        .filter(
          (row) => row.ev === "auto_capture_finish" && row.harness === "pi",
        )
        .map((row) => row.reason),
    ).toEqual(["completed", "completed"]);
    expect(
      evidence.some(
        (row) =>
          row.ev === "auto_capture_skipped" && row.reason === "host_shutdown",
      ),
    ).toBe(false);
    expect(generated).toEqual(["active", "queued"]);
  } finally {
    release.resolve();
    await (shutdown ?? emit("session_shutdown", "active"));
    await Promise.allSettled(turns);
  }
});
