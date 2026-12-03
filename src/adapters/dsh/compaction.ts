import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-compaction";
import type { GenerateOptions } from "@deepseek-ai/dsh-llm";
import type { Session } from "@deepseek-ai/dsh-session";
import type { LifecycleHandlers } from "opencode-self-improvement/host";

/** Preserve dsh's summarizer and cached prefix; add only a trailing instruction. */
export function registerCompaction(
  ctx: Context,
  handlers: LifecycleHandlers,
  closing: () => boolean,
  track: <T>(work: Promise<T>) => Promise<T>,
) {
  // Key by the native session object, never retain a dead session by its id.
  let prepared = new WeakMap<Session, () => void>();
  const clear = (session: Session) => prepared.get(session)?.();
  const pending = new Map<string, Promise<void>>();
  const release = [
    ctx.on(
      "llm/stream",
      async function* (request: GenerateOptions<string>, next) {
        if (request.purpose !== "compaction" || closing()) {
          yield* next();
          return;
        }
        const session = ctx.sessions
          .list()
          .find((s) => s.id === request.sessionId);
        // No process-directory fallback: an unidentified request receives no anchors.
        if (!session?.header.cwd) {
          yield* next();
          return;
        }
        request.signal?.throwIfAborted();
        await pending.get(session.id);
        handlers.identity({
          sessionID: session.id,
          directory: session.header.cwd,
        });
        const anchors: string[] = [];
        await track(
          handlers.compact({
            sessionID: session.id,
            phase: "prepare",
            capture: false,
            transcript: undefined,
            appendSystem: (text) => anchors.push(text),
          }),
        );
        request.signal?.throwIfAborted();
        if (closing()) throw new Error("Memory adapter is shutting down");
        clear(session);
        const forget = () => {
          request.signal?.removeEventListener("abort", forget);
          if (prepared.get(session) === forget) prepared.delete(session);
        };
        prepared.set(session, forget);
        request.signal?.addEventListener("abort", forget, { once: true });
        // The native backend owns this mutable envelope. Its history entries can be
        // frozen/reused: never mutate them or prepend to the cache-aligned prefix.
        if (anchors.length)
          request.messages = [
            ...request.messages,
            {
              role: "user",
              content: [{ type: "text", text: anchors.join("\n\n") }],
            },
          ];
        let finished = false;
        try {
          yield* next();
          finished = true;
        } finally {
          // Includes a thrown provider error and a consumer closing the iterator.
          // Successful streams wait for the durable end marker, but remain abortable.
          if (!finished || request.signal?.aborted) forget();
        }
      },
      { prepend: true },
    ),
    ctx.on("session/event", (session, event) => {
      if (event.type === "compaction/start" || event.type === "turn/end") {
        clear(session);
        return;
      }
      if (
        event.type !== "compaction/end" ||
        !prepared.has(session) ||
        closing()
      )
        return;
      clear(session);
      // A model answer alone is not a committed summary. Failed native compactions
      // must not complete core bookkeeping or invalidate its context epoch.
      if (event.data.error !== undefined) return;
      handlers.identity({
        sessionID: session.id,
        directory: session.header.cwd,
      });
      const prior = pending.get(session.id) ?? Promise.resolve();
      const work = track(
        prior.then(() =>
          handlers.compact({
            sessionID: session.id,
            phase: "complete",
            capture: false,
            transcript: undefined,
          }),
        ),
      );
      pending.set(session.id, work);
      const clearPending = () => {
        if (pending.get(session.id) === work) pending.delete(session.id);
      };
      void work.then(clearPending, clearPending);
    }),
    ctx.on("session/disposed", (session) => clear(session)),
  ];
  return {
    async settled(sessionID: string) {
      await pending.get(sessionID);
    },
    dispose() {
      for (const off of release) off();
      for (const session of ctx.sessions.list()) clear(session);
      prepared = new WeakMap();
    },
  };
}
