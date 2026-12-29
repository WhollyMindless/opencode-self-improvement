import { expect, spyOn, test } from "bun:test";
import { type Fake, loadFailure, turn } from "../../e2e/support/harness.ts";

async function runChild(script: string, limit: number, server?: string) {
  const child = Bun.spawn([process.execPath, "-e", script], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const original = process.env.OPENCODE_BIN;
  const spawn = spyOn(Bun, "spawn").mockReturnValue(child);
  try {
    process.env.OPENCODE_BIN = process.execPath;
    const fake = { reset: async () => {} } as Fake;
    const guest = { root: "", memoryDir: "", projDir: process.cwd(), env: {} };
    return await turn(fake, guest, "private prompt", limit, server);
  } finally {
    spawn.mockRestore();
    if (original === undefined) delete process.env.OPENCODE_BIN;
    else process.env.OPENCODE_BIN = original;
    if (child.exitCode === null && child.signalCode === null) child.kill(9);
    await child.exited;
  }
}

test("a child failure keeps its own exit code", async () => {
  const result = await runChild("process.exit(17)", 10000);
  expect(result.exit).toBe(17);
  expect(loadFailure(result)).toBe("opencode run exited 17");
}, 15000);

for (const mode of ["--standalone", "--server"]) {
  test(`turn reports the ${mode} watchdog and child exit without the prompt or URL`, async () => {
    const server = mode === "--server" ? "http://private-host" : undefined;
    const result = runChild("setTimeout(()=>{},30000)", 25, server);
    await expect(result).rejects.toThrow(
      new RegExp(
        `^opencode run ${mode} watchdog fired after \\d+ ms \\(limit 25 ms\\), child exited -?\\d+(?: \\(SIG[A-Z]+\\))?$`,
      ),
    );
  });
}
