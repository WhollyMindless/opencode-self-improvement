import * as dispatcher from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { verifyOhMyPiLifetime } from "../../src/adapters/oh-my-pi/lifetime.ts";

/** SDK embeddings pass their own dispatcher instead of relying on the CLI loader. */
export const nativeLifetime = {
  shutdownGrantMs: dispatcher.SESSION_SHUTDOWN_HANDLER_TIMEOUT_MS,
  verify: () => verifyOhMyPiLifetime(dispatcher),
};
