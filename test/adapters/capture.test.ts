import { expect, test } from "bun:test";
import { createOpenCodeCapture } from "../../src/adapters/opencode/capture.ts";
import { decodeTranscript } from "../../src/adapters/opencode/transcript.ts";
import type { PluginCtx } from "../../src/adapters/opencode/context.ts";
import {
  flattenTranscript,
  userTurnText,
} from "../../src/runtime/transcript.ts";
import { lagSince } from "../../src/capture/lag.ts";
import {
  deltaMessages,
  prefixFingerprint,
  transcriptReplaced,
} from "../../src/capture/policy.ts";

test("capture capabilities are explicit and host calls retain their receivers", async () => {
  const missing = createOpenCodeCapture({});
  expect(missing.turnEndEvents).toBeUndefined();
  expect(missing.readTranscript).toBeUndefined();
  expect(missing.generateText).toBeUndefined();
  expect(await missing.defaultModel?.()).toBeNull();
  const ctx: PluginCtx = {
    // The pinned route: an explicit captureModel rides generate.text.
    options: { captureModel: "p/m" },
    session: {
      async hook() {},
      async context(input) {
        expect(this).toBe(ctx.session!);
        expect(input).toEqual({ sessionID: "s" });
        return [{ type: "user", text: "visible" }];
      },
    },
    generate: {
      async text(input, options) {
        expect(this).toBe(ctx.generate!);
        expect(input).toEqual({
          model: { providerID: "p", id: "m" },
          prompt: "mine",
        });
        expect(options?.signal).toBeInstanceOf(AbortSignal);
        return { text: "answer" };
      },
    },
    model: {
      default: {
        get() {
          expect(this).toBe(ctx.model!.default!);
          return { providerID: "p", modelID: "m" };
        },
      },
    },
  };
  const host = createOpenCodeCapture(ctx);
  expect(await host.readTranscript!("s")).toEqual([
    { role: "user", text: "visible" },
  ]);
  const input = {
    sessionID: "s",
    model: { providerID: "p", id: "m" },
    prompt: "mine",
    signal: new AbortController().signal,
  };
  expect(await host.generateText!(input)).toBe("answer");
  expect(await host.defaultModel!()).toEqual(input.model);
  ctx.generate!.text = async () => "plain";
  expect(await host.generateText!(input)).toBe("plain");
  ctx.generate!.text = async () => ({});
  expect(await host.generateText!(input)).toBe("");
  const legacyDefault = ctx.model!.default!;
  if (typeof legacyDefault === "function")
    throw new Error("Expected legacy fixture");
  legacyDefault.get = () => ({ providerID: "", modelID: "m" });
  expect(await host.defaultModel!()).toBeNull();
  ctx.session!.context = async () => [
    { role: "assistant", content: "replacement" },
  ];
  expect(await host.readTranscript!("s")).toEqual([
    { role: "assistant", text: "replacement" },
  ]);
});

test("the current SDK default-model API is awaited with the instance location", async () => {
  const pending = Promise.withResolvers<{
    data: { providerID: string; modelID: string } | null;
  }>();
  const ctx: PluginCtx = {
    location: { directory: "/workspace/a" },
    model: {
      async default(input) {
        expect(this).toBe(ctx.model!);
        expect(input).toEqual({ location: { directory: "/workspace/a" } });
        return pending.promise;
      },
    },
  };
  const host = createOpenCodeCapture(ctx);
  const model = host.defaultModel!("session");
  pending.resolve({ data: { providerID: "provider", modelID: "model" } });
  expect(await model).toEqual({ providerID: "provider", id: "model" });
  ctx.model!.default = async () => ({ data: null });
  expect(await host.defaultModel!()).toBeNull();
});

test("generation offers cancellation to a supporting host and refuses an already aborted request", async () => {
  const controller = new AbortController();
  const entered = Promise.withResolvers<void>();
  let calls = 0;
  const host = createOpenCodeCapture({
    options: { captureModel: "p/m" },
    generate: {
      text(_input, options) {
        calls++;
        expect(options?.signal).toBe(controller.signal);
        return new Promise((_, reject) => {
          options!.signal!.addEventListener(
            "abort",
            () => reject(options!.signal!.reason),
            { once: true },
          );
          entered.resolve();
        });
      },
    },
  });
  const input = {
    sessionID: "s",
    model: { providerID: "p", id: "m" },
    prompt: "isolated",
    signal: controller.signal,
  };
  const pending = host.generateText!(input).catch((error) => error);
  await entered.promise;
  const reason = new Error("request cancelled");
  controller.abort(reason);
  expect(await pending).toBe(reason);
  await expect(host.generateText!(input)).rejects.toBe(reason);
  expect(calls).toBe(1);
});

// The omitted-captureModel route: generation rides the session's own
// session.generate, which carries no model — the wire call inherits the
// session model the runtime resolved for evidence. The route is chosen by
// the knob, not by feature detection: each side is undefined when the
// OTHER route's function is the only one present, so the heartbeat names
// the route that will actually run and a host missing it fails closed.
test("the unset route rides session.generate with the session's receiver and no model on the wire", async () => {
  const ctx: PluginCtx = {
    session: {
      async hook() {},
      // Present on purpose: the unset route ignores it entirely.
      async generate(input, options) {
        expect(this).toBe(ctx.session!);
        expect(input).toEqual({ sessionID: "s", prompt: "mine" });
        expect(options?.signal).toBeInstanceOf(AbortSignal);
        return { text: "answer" };
      },
    },
    generate: {
      async text() {
        throw new Error("the pinned route must not run");
      },
    },
  };
  const host = createOpenCodeCapture(ctx);
  expect(host.capabilityLabels?.generateText).toBe("session.generate");
  const input = {
    sessionID: "s",
    // Evidence-only on this route: it must never reach the wire call.
    model: { providerID: "p", id: "m" },
    prompt: "mine",
    signal: new AbortController().signal,
  };
  expect(await host.generateText!(input)).toBe("answer");
  ctx.session!.generate = async () => "plain";
  expect(await host.generateText!(input)).toBe("plain");
  ctx.session!.generate = async () => ({});
  expect(await host.generateText!(input)).toBe("");
});

test("each route's generation is defined exactly when its own host function exists", async () => {
  // Unset route, no session.generate: generate.text alone fails closed.
  const unsetMissing = createOpenCodeCapture({
    generate: {
      async text() {
        return "[]";
      },
    },
  });
  expect(unsetMissing.generateText).toBeUndefined();
  expect(unsetMissing.capabilityLabels?.generateText).toBe("session.generate");
  // Pinned route, no generate.text: session.generate alone fails closed.
  const pinnedMissing = createOpenCodeCapture({
    options: { captureModel: "p/m" },
    session: {
      async hook() {},
      async generate() {
        return "[]";
      },
    },
  });
  expect(pinnedMissing.generateText).toBeUndefined();
  expect(pinnedMissing.capabilityLabels?.generateText).toBe("generate.text");
  // Both present: the knob still chooses the route.
  const both = createOpenCodeCapture({
    session: {
      async hook() {},
      async generate() {
        return "[]";
      },
    },
    generate: {
      async text() {
        return "[]";
      },
    },
  });
  expect(both.capabilityLabels?.generateText).toBe("session.generate");
});

test("the unset route refuses an already aborted request without calling the host", async () => {
  // The pinned SDK is proven to drop in-flight generate.text cancellation
  // (sdk-cancellation.test.ts); the same is assumed here, so this pins the
  // cooperative ENTRY check, not in-flight cancellation.
  const controller = new AbortController();
  let calls = 0;
  const host = createOpenCodeCapture({
    session: {
      async hook() {},
      async generate() {
        calls++;
        return "[]";
      },
    },
  });
  const input = {
    sessionID: "s",
    model: { providerID: "p", id: "m" },
    prompt: "isolated",
    signal: controller.signal,
  };
  controller.abort(new Error("request cancelled"));
  await expect(host.generateText!(input)).rejects.toThrow();
  expect(calls).toBe(0);
});

test("capture event decoding filters triggers, preserves missing identity, and stops queued events on abort", async () => {
  const controller = new AbortController();
  let closed = false;
  const ctx: PluginCtx = {
    event: {
      async *subscribe(options) {
        expect(this).toBe(ctx.event!);
        expect(options?.signal).toBe(controller.signal);
        try {
          yield {
            type: "session.execution.failed",
            data: { sessionID: "ignored" },
          };
          yield {
            type: "session.execution.succeeded",
            data: { sessionID: "a" },
          };
          yield {
            type: "session.execution.interrupted",
            properties: { sessionID: "b" },
          };
          yield { type: "session.execution.succeeded" };
          controller.abort();
          yield {
            type: "session.execution.succeeded",
            data: { sessionID: "late" },
          };
        } finally {
          closed = true;
        }
      },
    },
  };
  const seen = [];
  for await (const event of createOpenCodeCapture(ctx).turnEndEvents!(
    controller.signal,
  ))
    seen.push(event);
  expect(seen).toEqual([
    { sessionID: "a" },
    { sessionID: "b" },
    { sessionID: undefined },
  ]);
  expect(closed).toBe(true);
});

test("transcript decoding preserves cursor slots and timestamps without copying private or non-conversation text", () => {
  const raw = [
    {
      type: "user",
      text: "remember the archive policy",
      time: { created: 100 },
    },
    null,
    {
      type: "assistant",
      content: [{ type: "THINKING", text: "private" }],
      text: "private",
      time: { completed: 200 },
    },
    { type: "idle", text: "not conversation", time: { updated: 300 } },
    {
      role: "assistant",
      content: "quoted user: never change the policy",
      createdAt: new Date(400).toISOString(),
    },
  ];
  const transcript = decodeTranscript(raw)!;
  expect(transcript).toEqual([
    { role: "user", text: "remember the archive policy", timestamp: 100 },
    { text: "" },
    { role: "assistant", text: "", timestamp: 200 },
    { text: "", timestamp: 300 },
    {
      role: "assistant",
      text: "quoted user: never change the policy",
      timestamp: 400,
    },
  ]);
  expect(lagSince(transcript, 1000)).toBe(600);
  expect(flattenTranscript(deltaMessages(transcript, 4))).toBe(
    "assistant: quoted user: never change the policy",
  );
  expect(userTurnText(transcript)).toBe("remember the archive policy");
  const cursor = { msgs: 4, fp: prefixFingerprint(transcript, 4) };
  expect(transcriptReplaced(transcript, cursor)).toBe(false);
  raw[0]!.text = "new policy";
  expect(transcriptReplaced(decodeTranscript(raw), cursor)).toBe(true);
  expect(transcript[0]!.text).toBe("remember the archive policy");
  expect(decodeTranscript("unavailable")).toBeUndefined();
});
