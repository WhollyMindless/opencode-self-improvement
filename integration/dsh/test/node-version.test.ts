import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

test("unsupported Node versions fail with an actionable requirement before loading dependencies", () => {
  const script = readFileSync(
    new URL("../scripts/check-node.mjs", import.meta.url),
    "utf8",
  );
  for (const version of [
    "20.20.2",
    "22.23.4",
    "24.8.0",
    "24.9.0",
    "24.15.0",
    "25.0.0",
  ]) {
    const messages: string[] = [];
    let exitCode: number | undefined;
    runInNewContext(script, {
      process: {
        versions: { node: version },
        exit(code: number) {
          exitCode = code;
        },
      },
      console: {
        error(message: string) {
          messages.push(message);
        },
      },
    });
    const supported = ["24.9.0", "24.15.0", "25.0.0"].includes(version);
    assert.equal(exitCode, supported ? undefined : 1);
    if (!supported)
      assert.match(
        messages.join(""),
        /requires Node >=24.9.0.*Switch Node versions/,
      );
    else assert.deepEqual(messages, []);
  }
});
