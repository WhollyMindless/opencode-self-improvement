import { expect, test } from "bun:test";
import { TestHost } from "../simulator/host.ts";
import { withTempStore } from "../helpers/temp-store.ts";
import { readEvidenceLog } from "../helpers/logfmt.ts";

const store = withTempStore({ prefix: "osi-lifetime-" });

test("installation rejects a false host shutdown grant before registering tools", async () => {
  const h = new TestHost("false-grant", { directory: store.root });
  Object.assign(h.host.capture, {
    lifetime: {
      shutdownGrantMs: null,
      verify: async () => ({ shutdownGrantMs: 2000 }),
    },
  });
  await expect(h.start()).rejects.toThrow("declared capture shutdown grant");
  expect(h.tools.size).toBe(0);
  await h.close();
});

test("a request longer than the verified invocation grant is refused before reading or generating", async () => {
  const h = new TestHost("short-grant", {
    directory: store.root,
    options: { autoCapture: true, captureRequestTimeoutMs: 4000 },
  });
  Object.assign(h.host.capture, {
    lifetime: {
      shutdownGrantMs: 2000,
      verify: async () => ({ shutdownGrantMs: 2000 }),
    },
    requestGrantMs: () => 2000,
  });
  try {
    await h.start();
    await h.turnEnd("short-grant");
    expect(h.modelReads.calls).toHaveLength(0);
    expect(h.transcriptReads.calls).toHaveLength(0);
    expect(h.generation.calls).toHaveLength(0);
    expect(
      readEvidenceLog().some(
        (l) =>
          l.ev === "auto_capture_refused" &&
          l.reason === "insufficient_host_grant",
      ),
    ).toBe(true);
  } finally {
    await h.close();
  }
});
