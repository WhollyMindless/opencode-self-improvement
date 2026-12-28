// The anchored retry in writeAtomic renames only while the destination still
// matches the `since` identity taken before the caller's read. If an
// out-of-band writer appends into the destination DURING the retry window,
// the premise of our publish is gone: the retry must abort with the original
// error, not publish a now-stale copy over the row the immediate failure
// preserved. POSIX renames never fail on reader contention, hence the
// Windows gate; the red leg is windows-latest CI.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { withBlockedRename } from "../helpers/blocked-rename.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileIdentity, writeAtomic } from "../../src/core/logfmt/publish.ts";
import { removeStore } from "../helpers/remove-store.ts";

const skip = process.platform !== "win32";

describe.skipIf(skip)(
  "anchored publish under Windows reader contention",
  () => {
    let root: string;

    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), "osi-since-"));
    });
    afterEach(() => {
      removeStore(root);
    });

    test("a destination touched mid-window aborts the retry; the foreign row survives", async () => {
      const file = join(root, "2026-01-01.logfmt");
      writeFileSync(file, "ts=2026-01-01T00:00:00.000Z a=1\n");
      const since = await fileIdentity(file);

      await withBlockedRename(
        file,
        async () => {
          await expect(
            writeAtomic(file, "ts=2026-01-01T00:00:00.000Z a=2\n", since),
          ).rejects.toThrow();
        },
        { append: "ts=2026-01-01T00:00:00.100Z foreign=1\n" },
      );
      const text = readFileSync(file, "utf8");
      expect(text).toInclude("foreign=1"); // the retry must NOT bury the append
      expect(text).not.toInclude("a=2"); // and our stale copy must not land
      expect(existsSync(file)).toBe(true);
    });

    test("control: an untouched destination lets the anchored retry land", async () => {
      const file = join(root, "2026-01-02.logfmt");
      writeFileSync(file, "ts=2026-01-02T00:00:00.000Z a=1\n");
      const since = await fileIdentity(file);
      await withBlockedRename(
        file,
        () => writeAtomic(file, "ts=2026-01-02T00:00:00.000Z a=2\n", since),
        { blockRetry: true },
      );
      expect(readFileSync(file, "utf8")).toInclude("a=2");
    });
  },
);
