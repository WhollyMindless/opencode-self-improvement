import { test } from "node:test";
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { Context } from "@deepseek-ai/cordis";
import Sessions, { SessionId } from "@deepseek-ai/dsh-session";
import Llm from "@deepseek-ai/dsh-llm";
import type { GenerateOptions } from "@deepseek-ai/dsh-llm";
import { CompactionId } from "@deepseek-ai/dsh-compaction";
import type {
  LifecycleHandlers,
  CompactionEvent,
} from "opencode-self-improvement/host";
import { registerCompaction } from "../../../src/adapters/dsh/compaction.js";

test("native compaction seam preserves prefix/routing, gates completion, and awaits bookkeeping", async () => {
  const ctx = new Context();
  try {
    await ctx.plugin(Sessions);
    await ctx.plugin(Llm);
    const session = ctx.sessions.create(SessionId("owner"), {
      meta: { cwd: process.cwd() },
    });
    const events: CompactionEvent[] = [];
    let prepare: (() => Promise<void>) | undefined;
    let completion: (() => Promise<void>) | undefined;
    const active = new Set<Promise<unknown>>();
    const track = <T>(work: Promise<T>) => {
      active.add(work);
      void work.then(
        () => active.delete(work),
        () => active.delete(work),
      );
      return work;
    };
    const handlers: LifecycleHandlers = {
      async beforeTool() {},
      async afterTool() {},
      async context() {},
      async prompt() {},
      async usage() {},
      error() {},
      identity(value) {
        assert.equal(value.directory, process.cwd());
      },
      async compact(event) {
        events.push(event);
        assert.equal(event.capture, false);
        if (event.phase === "prepare") {
          await prepare?.();
          event.appendSystem?.("ANCHOR");
        } else await completion?.();
      },
    };
    const requests: GenerateOptions<string>[] = [];
    let providerFailure = false;
    ctx.on("llm/stream", async function* (request) {
      requests.push(request);
      if (providerFailure) throw new Error("scripted provider failure");
      yield { type: "finish", reason: { kind: "stop" } };
    });
    // Register preparation after a terminal provider to reproduce asynchronous
    // profile activation order. It must still run before that provider.
    const integration = registerCompaction(ctx, handlers, () => false, track);
    const prefix = Object.freeze({
      role: "user" as const,
      content: Object.freeze([
        { type: "text" as const, text: "immutable history" },
      ]),
    });
    const makeRequest = (sessionId = session.id): GenerateOptions<string> => ({
      provider: "chosen-provider",
      model: "chosen-model",
      sessionId,
      purpose: "compaction",
      messages: [{ role: prefix.role, content: [...prefix.content] }],
      tools: [],
      maxTokens: 1234,
    });
    const stream = async (request: GenerateOptions<string>) => {
      // The generic purpose parameter is for forwarding foreign native purposes.
      for await (const _chunk of ctx.llm.stream(request as GenerateOptions)) {
        /* consume */
      }
    };
    const request = makeRequest();
    Object.freeze(request.messages[0]);
    const original = JSON.stringify(request.messages);
    await stream(request);
    assert.equal(JSON.stringify(request.messages.slice(0, -1)), original);
    assert.equal(request.provider, "chosen-provider");
    assert.equal(request.model, "chosen-model");
    assert.equal(request.maxTokens, 1234);
    assert.equal(request.system, undefined);
    assert.deepEqual(request.messages.at(-1)?.content, [
      { type: "text", text: "ANCHOR" },
    ]);
    assert.equal(
      events.length,
      1,
      "stream completion alone must not complete compaction",
    );
    session.append("compaction/end", {
      compactionId: CompactionId("failed"),
      turn: null,
      error: "failed commit",
    });
    await integration.settled(session.id);
    assert.equal(
      events.length,
      1,
      "failed transaction must not complete bookkeeping",
    );

    await stream(makeRequest());
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    completion = async () => {
      entered.resolve();
      await release.promise;
    };
    session.append("compaction/end", {
      compactionId: CompactionId("success"),
      turn: null,
    });
    await entered.promise;
    let settled = false;
    const waiting = integration.settled(session.id).then(() => {
      settled = true;
    });
    await Promise.resolve();
    assert.equal(settled, false);
    assert.equal(
      active.size,
      1,
      "core disposal can join the active completion",
    );
    release.resolve();
    await waiting;
    assert.equal(events.filter((e) => e.phase === "complete").length, 1);

    completion = undefined;
    const completeCount = () =>
      events.filter((e) => e.phase === "complete").length;
    const rejectStaleCompletion = async () => {
      const before = completeCount();
      session.append("compaction/end", {
        compactionId: CompactionId("stale"),
        turn: null,
      });
      await integration.settled(session.id);
      assert.equal(
        completeCount(),
        before,
        "abandoned preparation must not complete a later transaction",
      );
    };
    const cancelled = new AbortController();
    await stream({ ...makeRequest(), signal: cancelled.signal });
    cancelled.abort(); // No compaction/end: cancellation after the provider answered.
    await rejectStaleCompletion();
    providerFailure = true;
    await assert.rejects(stream(makeRequest()), /scripted provider failure/);
    providerFailure = false;
    await rejectStaleCompletion();
    const iterator = ctx.llm
      .stream(makeRequest() as GenerateOptions)
      [Symbol.asyncIterator]();
    await iterator.next();
    await iterator.return?.();
    await rejectStaleCompletion();
    await stream(makeRequest());
    session.append("compaction/start", {
      compactionId: CompactionId("new-transaction"),
      turn: null,
    });
    await rejectStaleCompletion();
    await stream(makeRequest());
    ctx.emit("session/disposed", session);
    await rejectStaleCompletion();
    await stream(makeRequest());
    session.append("compaction/end", {
      compactionId: CompactionId("retry-success"),
      turn: null,
    });
    await integration.settled(session.id);
    assert.equal(completeCount(), 2, "a fresh retry still completes");

    const count = events.length;
    await stream(makeRequest(SessionId("unknown")));
    await stream({ ...makeRequest(), purpose: undefined });
    assert.equal(
      events.length,
      count,
      "unknown sessions and ordinary requests receive no anchors",
    );
    const abort = new AbortController();
    prepare = async () => {
      abort.abort();
    };
    const sent = requests.length;
    await assert.rejects(stream({ ...makeRequest(), signal: abort.signal }));
    assert.equal(
      requests.length,
      sent,
      "cancelled preparation cannot dispatch inference",
    );
    prepare = undefined;
    const disposalSignal = new AbortController().signal;
    await stream({ ...makeRequest(), signal: disposalSignal });
    assert.equal(getEventListeners(disposalSignal, "abort").length, 1);
    integration.dispose();
    assert.equal(
      getEventListeners(disposalSignal, "abort").length,
      0,
      "disposal releases abort listeners",
    );
    await stream(makeRequest());
    assert.equal(
      requests.at(-1)?.messages.length,
      1,
      "disposal removes the request hook",
    );
  } finally {
    await ctx.fiber.dispose();
  }
});
