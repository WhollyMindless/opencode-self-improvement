import { expect, spyOn } from "bun:test";
import { appendFileSync, closeSync, openSync } from "node:fs";
import * as fs from "node:fs/promises";
import { waitFor } from "./wait-for.ts";

// A real Windows reader refuses replacement but permits appends. Hold the
// error at the filesystem boundary until all writers have tried their rename.
// A single writer can also be held through its first retry. Freeze only the
// retry clock through the final decision, leaving the real I/O and timers live.
export async function withBlockedRename(
  file: string,
  run: () => Promise<unknown>,
  {
    append,
    writers = 1,
    blockRetry = false,
  }: { append?: string; writers?: number; blockRetry?: boolean } = {},
) {
  const rename = fs.rename;
  const blocked = new Set<string>();
  let restoreClock: (() => void) | undefined;
  let refusals = 0;
  let released = false;
  const fd = openSync(file, "r");
  let barrierError: unknown;
  function release() {
    if (released) return;
    closeSync(fd);
    released = true;
  }
  const spy = spyOn(fs, "rename").mockImplementation(async (from, to) => {
    if (to !== file || released) return rename(from, to);
    try {
      await rename(from, to);
    } catch (error) {
      if (
        !["EPERM", "EACCES", "EBUSY"].includes(
          (error as NodeJS.ErrnoException).code ?? "",
        )
      )
        throw error;
      blocked.add(String(from));
      refusals++;
      if (blockRetry && refusals === 1) {
        const clock = spyOn(Date, "now").mockReturnValue(Date.now());
        restoreClock = () => clock.mockRestore();
        throw error;
      }
      if (blocked.size === writers) {
        if (append !== undefined) appendFileSync(file, append);
        release();
      } else {
        try {
          await waitFor(() => released, {
            message: "both writers to reach the held destination",
          });
        } catch (err) {
          barrierError = err;
          release();
        }
      }
      throw error;
    }
  });
  try {
    await run().catch((err) => {
      throw barrierError ?? err;
    });
    if (barrierError) throw barrierError;
    expect(refusals).toBe(writers + Number(blockRetry));
    expect(blocked.size).toBe(writers);
    expect(released).toBe(true);
    const attempts = spy.mock.calls.filter(([, dest]) => dest === file).length;
    if (append !== undefined) expect(attempts).toBe(refusals);
    else expect(attempts).toBeGreaterThan(refusals);
  } finally {
    restoreClock?.();
    spy.mockRestore();
    release();
  }
}
