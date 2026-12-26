import { expect, test } from "bun:test";
import { join } from "node:path";

test("the docked memory panel scrolls through the entire report after resizing", async () => {
  const child = Bun.spawn(
    [
      process.execPath,
      "--preload",
      "@opentui/solid/preload",
      join(import.meta.dir, "render-panel.tsx"),
    ],
    { stderr: "pipe", stdout: "ignore" },
  );
  const errors = await new Response(child.stderr).text();
  expect(await child.exited, errors).toBe(0);
}, 30_000);
