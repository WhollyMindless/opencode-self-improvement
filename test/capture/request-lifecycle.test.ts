import { beforeEach, expect, test } from "bun:test";
import { resetCaptureCooldowns } from "../../src/runtime/capture.ts";
import { holdCaptureDeadline } from "../helpers/capture-deadline.ts";
import { checkpoint } from "../simulator/control.ts";
import { TestHost } from "../simulator/host.ts";
import { withTempStore } from "../helpers/temp-store.ts";
import { readEvidenceLog } from "../helpers/logfmt.ts";
import { captureHealth } from "../../src/status/metrics.ts";
import { captureLines } from "../../src/status/report.ts";
import { loadAll } from "../../src/store/files/load.ts";
import {
  captureRequestTimeout,
  createCaptureRequest,
} from "../../src/capture/request.ts";

const store = withTempStore({ prefix: "osi-request-" });
beforeEach(() => resetCaptureCooldowns());

const transcript = [
  {
    role: "user" as const,
    text: "Remember the verified archive retention policy. The nightly archive job keeps fourteen days of tarballs and the batch importer respects the staging rate limit per key while preparing the deployment tooling.",
  },
];

for (const ending of ["request_timeout", "host_cancelled"] as const) {
  test(`${ending} aborts the actual provider signal and leaves a terminal receipt before disposal`, async () => {
    const h = new TestHost("request", {
      directory: store.root,
      options: {
        autoCapture: true,
        captureRequestTimeoutMs: 1000,
      },
    });
    h.transcripts.set(ending, transcript);
    await h.start();
    const held = h.generation.pause("never answering provider");
    const deadline = holdCaptureDeadline(1000);
    try {
      const turn = h.turnEnd(ending);
      await held.entered;
      const signal = h.generationSignals[0]!;
      expect(signal.aborted).toBe(false);
      const aborted = Promise.withResolvers<void>();
      signal.addEventListener("abort", () => aborted.resolve(), { once: true });
      if (ending === "request_timeout") deadline.expire();
      else h.captureCancellation.abort();
      await checkpoint("provider abort", aborted.promise);
      await turn;
      expect(signal.aborted).toBe(true);
      expect(
        readEvidenceLog()
          .filter((l) => l.ev === "auto_capture_finish")
          .map((l) => l.reason),
      ).toEqual([ending]);
      // The cut-pass count leans on this premise: an aborted pass writes
      // no `capture_lag` row, so a lag row never doubles as a close for a
      // pass its refusal already closed.
      expect(readEvidenceLog().filter((l) => l.ev === "capture_lag")).toEqual(
        [],
      );
      await h.dispose();
      const evidence = readEvidenceLog();
      held.resolve(
        JSON.stringify([
          {
            type: "context",
            scope: "archive",
            content: "A late answer must not write.",
            status: "settled",
          },
        ]),
      );
      await new Promise((resolve) => setImmediate(resolve));
      expect(await loadAll()).toEqual([]);
      expect(readEvidenceLog()).toEqual(evidence);
    } finally {
      deadline.restore();
      await h.close();
    }
  });
}

test("expiry during a transcript read refuses capture before generation", async () => {
  const h = new TestHost("request", {
    directory: store.root,
    options: { autoCapture: true, captureRequestTimeoutMs: 1000 },
  });
  await h.start();
  const read = h.transcriptReads.pause("transcript read");
  const deadline = holdCaptureDeadline(1000);
  try {
    const turn = h.turnEnd("slow-read");
    await read.entered;
    deadline.expire();
    await turn;
    const evidence = readEvidenceLog();
    expect(
      evidence.filter(
        (l) => l.ev === "auto_capture_start" || l.ev === "auto_capture_finish",
      ),
    ).toEqual([]);
    expect(
      evidence
        .filter((l) => l.ev === "auto_capture_refused")
        .map((l) => l.reason),
    ).toEqual(["request_timeout"]);
    read.resolve(transcript);
    await new Promise((resolve) => setImmediate(resolve));
    expect(h.generation.calls).toHaveLength(0);
    expect(readEvidenceLog()).toEqual(evidence);
    expect(await loadAll()).toEqual([]);
  } finally {
    deadline.restore();
    await h.close();
  }
});

test("a request deadline starts at request creation, independently of teardown", async () => {
  const request = createCaptureRequest(25);
  try {
    await expect(request.run(() => new Promise(() => {}))).rejects.toThrow(
      "request_timeout",
    );
    expect(request.signal.aborted).toBe(true);
  } finally {
    request.finish();
  }
});

test("request deadline configuration rejects unbounded and invalid inputs", () => {
  expect(captureRequestTimeout({})).toBe(60_000);
  for (const value of [0, -1, NaN, Infinity, "60", 1.5, 2_147_483_648])
    expect(() =>
      captureRequestTimeout({ captureRequestTimeoutMs: value }),
    ).toThrow("positive integer");
});

test("capture reports use explicit terminal reasons instead of inferring missing completion", () => {
  const at = new Date().toISOString();
  for (const reason of [
    "completed",
    "request_timeout",
    "host_shutdown",
    "insufficient_host_grant",
  ])
    expect(
      captureLines(
        captureHealth([
          `ev=plugin_load ts=${at} capture=on`,
          `ev=auto_capture_start ts=${at}`,
          `ev=auto_capture_finish ts=${at} reason=${reason}`,
        ]),
      ).join("\n"),
    ).toContain(`last outcome ${reason}`);
});
