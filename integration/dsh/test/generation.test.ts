import { test } from "node:test";
import assert from "node:assert/strict";
import { Context } from "@deepseek-ai/cordis";
import Sessions from "@deepseek-ai/dsh-session";
import Projections from "@deepseek-ai/dsh-session-projection";
import Llm, { LlmAdapter } from "@deepseek-ai/dsh-llm";
import type { GenerateOptions, StreamChunk } from "@deepseek-ai/dsh-llm";
import { createCapture } from "../../../src/adapters/dsh/capture.js";

test("native generation rejects incomplete responses and hides opaque provider errors", async () => {
  const ctx = new Context();
  const opaque = "yM7aV3pD8jH2bQ6xL9tN4wR1kF5sC0eG";
  let mode = "ok";
  let cancellation = new AbortController();
  class Provider extends LlmAdapter {
    override async resolveModel(provider: string, model: string) {
      return { provider, id: model, name: model };
    }
    override async *stream(
      options: GenerateOptions,
    ): AsyncIterable<StreamChunk> {
      assert.equal(options.signal, cancellation.signal);
      assert.equal(options.tools, undefined);
      assert.equal(options.purpose, "osi-memory-capture");
      if (mode === "throw") throw new Error(opaque);
      yield { type: "reasoning-delta", index: 0, text: "private reasoning" };
      yield { type: "text-delta", index: 1, text: "[ ]" };
      if (mode === "missing-finish") return;
      yield {
        type: "finish",
        reason: { kind: mode === "truncated" ? "max-tokens" : "stop" },
      };
      if (mode === "abort-after-finish") cancellation.abort("host_shutdown");
    }
  }
  try {
    for (const service of [Sessions, Projections, Llm])
      await ctx.plugin(service);
    ctx.llm.registerAdapter(["configured"], new Provider());
    const capture = await createCapture(
      ctx,
      {
        shutdownGrantMs: null,
        async verify() {
          return { shutdownGrantMs: null };
        },
      },
      () => {},
      () => {},
    );
    const generate = () =>
      capture.host.generateText!({
        sessionID: "test",
        model: { providerID: "configured", id: "model" },
        prompt: "Only this supplied prompt",
        signal: cancellation.signal,
      });
    assert.equal(await generate(), "[ ]");
    for (mode of [
      "throw",
      "missing-finish",
      "truncated",
      "abort-after-finish",
    ]) {
      cancellation = new AbortController();
      await assert.rejects(generate(), (error) => {
        assert.ok(error instanceof Error);
        assert.equal(
          error.message,
          mode === "abort-after-finish"
            ? "Capture request cancelled"
            : "Capture provider request failed",
        );
        assert.equal(error.cause, undefined);
        assert.ok(!String(error).includes(opaque));
        return true;
      });
    }
    capture.stop();
  } finally {
    await ctx.fiber.dispose();
  }
});
