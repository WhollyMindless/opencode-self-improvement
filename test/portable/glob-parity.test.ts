// The runtime-neutral primitives that replaced Bun.file,
// Bun.Glob and Bun.spawnSync on the store paths must behave like what they
// replaced. This test runs on Bun (the dev/test runtime) so it can diff the
// shims against the REAL Bun APIs on the exact patterns the store uses
// ("*.logfmt", "*") and on the cases a day-file directory actually contains:
// dotfiles, subdirectories, symlinked files, spaces, regex metacharacters.
// A behavior drift here is a silent wrong store listing, so it is pinned
// pair-by-pair rather than spot-checked.
import { afterAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listGlob, listGlobSync } from "../../src/core/runtime/glob.ts";
import { fileExists, readTextFile } from "../../src/core/runtime/fs.ts";
import { runCommandSync } from "../../src/core/runtime/proc.ts";

const root = mkdtempSync(join(tmpdir(), "glob-parity-"));
const names = [
  "2026-11-29.logfmt",
  "today.logfmt",
  "a file.logfmt",
  "a+b.logfmt",
  "a[b].logfmt",
  "notes.txt",
  ".hidden.logfmt",
  ".store-lock.today.logfmt.sqlite",
];
for (const n of names) writeFileSync(join(root, n), "x\n");
mkdirSync(join(root, "sub.logfmt")); // a DIRECTORY matching the day pattern
writeFileSync(join(root, "sub.logfmt", "nested.logfmt"), "x\n");
let canSymlink = true;
try {
  symlinkSync(join(root, "today.logfmt"), join(root, "link.logfmt"));
} catch (error) {
  if (
    process.platform !== "win32" ||
    (error as NodeJS.ErrnoException).code !== "EPERM"
  )
    throw error;
  canSymlink = false;
}
writeFileSync(join(root, "bom.json"), "\uFEFF{}\n");

afterAll(() => rmSync(root, { recursive: true, force: true }));

const sorted = (xs: string[]) => [...xs].sort();

async function bunScan(dir: string, pattern: string, onlyFiles: boolean) {
  const out: string[] = [];
  for await (const f of new Bun.Glob(pattern).scan({ cwd: dir, onlyFiles }))
    out.push(f);
  return out;
}

describe("listGlob parity with Bun.Glob", () => {
  test.skipIf(!canSymlink)(
    "symlink exclusion and existence match Bun",
    async () => {
      const want = sorted(await bunScan(root, "*.logfmt", true));
      expect(want).not.toContain("link.logfmt");
      expect(sorted(await listGlob(root, "*.logfmt"))).toEqual(want);
      expect(sorted(listGlobSync(root, "*.logfmt"))).toEqual(want);
      const link = join(root, "link.logfmt");
      expect(await fileExists(link)).toBe(await Bun.file(link).exists());
    },
  );
  test("*.logfmt matches the same file set", async () => {
    const want = sorted(await bunScan(root, "*.logfmt", true));
    expect(sorted(await listGlob(root, "*.logfmt"))).toEqual(want);
    expect(sorted(listGlobSync(root, "*.logfmt"))).toEqual(want);
    // The pin has to see the interesting members, not just equality.
    expect(want).toContain("a file.logfmt");
    expect(want).toContain("a[b].logfmt");
    expect(want).not.toContain(".hidden.logfmt"); // dot rule
    expect(want).not.toContain("sub.logfmt"); // onlyFiles drops the directory
    expect(want).not.toContain("nested.logfmt"); // single level, never recursive
  });

  test("*. with onlyFiles:false matches the same entry set", async () => {
    const want = sorted(await bunScan(root, "*", false));
    expect(sorted(await listGlob(root, "*", { onlyFiles: false }))).toEqual(
      want,
    );
    expect(sorted(listGlobSync(root, "*", { onlyFiles: false }))).toEqual(want);
    expect(want).toContain("sub.logfmt");
    expect(want).not.toContain(".hidden.logfmt");
  });

  test("a leading dot in the pattern reaches hidden names", async () => {
    const want = sorted(await bunScan(root, ".*.logfmt", true));
    expect(sorted(await listGlob(root, ".*.logfmt"))).toEqual(want);
    expect(want).toContain(".hidden.logfmt");
  });

  test("a missing directory throws on both, never []", async () => {
    const gone = join(root, "nope");
    await expect(bunScan(gone, "*.logfmt", true)).rejects.toThrow();
    await expect(listGlob(gone, "*.logfmt")).rejects.toThrow();
    expect(() => listGlobSync(gone, "*", { onlyFiles: false })).toThrow();
  });

  test("a file passed as the directory throws on both", async () => {
    await expect(
      bunScan(join(root, "today.logfmt"), "*", false),
    ).rejects.toThrow();
    expect(() => listGlobSync(join(root, "today.logfmt"), "*")).toThrow();
  });

  test("multi-level patterns are refused, not guessed", async () => {
    await expect(listGlob(root, "**/*.logfmt")).rejects.toThrow(/single-level/);
    expect(() => listGlobSync(root, "sub/*")).toThrow(/single-level/);
  });
});

describe("readTextFile / fileExists parity with Bun.file", () => {
  test("text reads the same bytes", async () => {
    expect(await readTextFile(join(root, "today.logfmt"))).toBe(
      await Bun.file(join(root, "today.logfmt")).text(),
    );
  });
  test("a leading BOM is stripped, as Bun.file().text() strips it", async () => {
    const p = join(root, "bom.json");
    const want = await Bun.file(p).text();
    const got = await readTextFile(p);
    expect(got).toBe(want);
    expect(got.charCodeAt(0)).not.toBe(0xfeff);
  });
  test("exists agrees for file, directory and miss", async () => {
    for (const p of [
      join(root, "today.logfmt"),
      join(root, "sub.logfmt"),
      join(root, "missing.logfmt"),
    ]) {
      expect(await fileExists(p)).toBe(await Bun.file(p).exists());
    }
  });
});

describe("runCommandSync parity with Bun.spawnSync", () => {
  test("a real git probe reports the same exit and bytes", () => {
    const bun = Bun.spawnSync(["git", "ls-files", "-z"], {
      cwd: import.meta.dir,
      stdout: "pipe",
      stderr: "pipe",
    });
    const shim = runCommandSync(["git", "ls-files", "-z"], {
      cwd: import.meta.dir,
    });
    expect(shim.exitCode).toBe(bun.exitCode);
    expect(shim.stdout?.toString()).toBe(bun.stdout.toString());
  });
  test("a timeout refuses on both with a null exit code", () => {
    const cmd = [process.execPath, "-e", "setTimeout(() => {}, 5000)"];
    const bun = Bun.spawnSync(cmd, {
      stdout: "pipe",
      stderr: "pipe",
      timeout: 100,
    });
    const shim = runCommandSync(cmd, {
      cwd: import.meta.dir,
      timeout: 100,
    });
    expect(bun.exitCode).toBeNull();
    expect(shim.exitCode).toBeNull();
  });
  test("stderr ignore yields null, pipe yields the bytes", () => {
    const cmd = [
      process.execPath,
      "-e",
      "console.log('out'); console.error('err')",
    ];
    const ignored = runCommandSync(cmd, {
      cwd: import.meta.dir,
      stderr: "ignore",
    });
    expect(ignored.stdout?.toString().trim()).toBe("out");
    expect(ignored.stderr).toBeNull();
    const piped = runCommandSync(cmd, { cwd: import.meta.dir });
    expect(piped.stderr?.toString().trim()).toBe("err");
  });
  test("a missing binary behaves like Bun's throw-or-nonzero, callers see failure", () => {
    // Bun throws for an unresolvable program; Node returns an error result.
    // Callers wrap BOTH shapes as failure, so the parity requirement is:
    // never exitCode 0, never a stdout that reads like success.
    const shim = runCommandSync(["definitely-not-a-real-binary-612"], {
      cwd: import.meta.dir,
    });
    expect(shim.exitCode).not.toBe(0);
    expect(shim.stdout?.toString() ?? "").toBe("");
  });
});
