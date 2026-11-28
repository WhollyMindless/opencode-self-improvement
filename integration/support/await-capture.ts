import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parseLine } from "../../src/core/logfmt/format.ts";

/** Keep a fresh real-host session open until background capture has an outcome. */
export async function awaitCapture(memoryDir: string): Promise<void> {
  const dir = join(memoryDir, "evidence");
  const deadline = performance.now() + 60_000;
  while (performance.now() < deadline) {
    const events = existsSync(dir)
      ? readdirSync(dir).flatMap((file) =>
          readFileSync(join(dir, file), "utf8")
            .trim()
            .split("\n")
            .map(parseLine),
        )
      : [];
    if (
      events.some(
        (event) =>
          event?.ev === "auto_capture_finish" ||
          event?.ev === "capture_lag" ||
          (event?.ev === "auto_capture_refused" &&
            event.reason === "capture_threw"),
      )
    )
      return;
    await Bun.sleep(25);
  }
  throw new Error("Background capture did not finish within 60 seconds");
}
