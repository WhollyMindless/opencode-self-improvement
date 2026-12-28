// Verified-memory tier: the three certificate outcomes (pass, fail,
// infrastructure failure) across the five model-facing channels — injection,
// contextual pull, recall tool, compaction anchor, frontier — plus the two
// confinement properties the execution surface owes: a certificate path that
// resolves outside the memory root is refused and never runs, and the child
// inherits a minimal environment. The F1 case is pinned on every channel: a
// row capture already code-checked, whose certificate then fails, must render
// STALE with NO [code-checked] marker and NO "rely on it" caveat — the tag may
// only ever mean "this render's certificate passed". The F2 companion is the
// fail-open half: a code-checked row whose certificate could not run (missing
// or refused) renders WITHOUT the marker — no certificate passed, so nothing
// vouches for it.
// Hermetic: temp OPENCODE_MEMORY_DIR + temp repo dirs + `sh` certificates
// written into the store, nothing real touched.
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  spyOn,
  test as portableTest,
} from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  claimVerdictFromContent,
  materializePremiseCertificate,
} from "../../src/capture/checked.ts";
import { register as registerRecallTool } from "../../src/tools/recall.ts";
import { AUTO_CAPTURE_TAG, CODE_CHECKED_TAG } from "../../src/core/tags.ts";
import { allowCertExec, memoryRoot } from "../../src/core/config/paths.ts";
import { formatLine } from "../../src/core/logfmt/format.ts";
import { resetState } from "../../src/core/state.ts";
import {
  rememberSessionDir,
  resetSessionScopes,
  setRepoScope,
} from "../../src/identity/repokey.ts";
import { compactionAnchor } from "../../src/inject/anchor.ts";
import { systemDigest } from "../../src/inject/digest.ts";
import { type TransformOutput, contextualPull } from "../../src/inject/pull.ts";
import { selectRelevant } from "../../src/recall/relevant.ts";
import {
  certificatesFor,
  confineCertificateWithIdentity,
  runCertificate,
  VERIFIED_CAVEAT_BODY,
} from "../../src/recall/verify.ts";
import { type Memory } from "../../src/store/model/memory.ts";
import { appendMemory } from "../../src/store/files/append.ts";
import { loadAll } from "../../src/store/files/load.ts";
import type { ToolDeps, ToolEditorLike } from "../../src/tools/deps.ts";
import { removeStore } from "../helpers/remove-store.ts";
import { sleep } from "../helpers/logfmt.ts";
import {
  canPlaceSymlink,
  canRunShell,
  hasSwapperTools,
  swapperEnv,
} from "../helpers/certificate-prerequisites.ts";

// Most cases execute a certificate. Keep the filesystem-only cases portable.
const test = portableTest.skipIf(!canRunShell);
const linkTest = portableTest.skipIf(!canRunShell || !canPlaceSymlink);

const SID = "ses-verified-tier";
const VOUCH = "Rely on them directly";

let root: string;
let repo: string;
let evil: string;
let evilRan: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "osi-verified-"));
  process.env.OPENCODE_MEMORY_DIR = join(root, "memory");
  // The suite exercises the engine UNDER opt-in: every certificate it seeds
  // must run. The default-off behaviour is pinned in its own describe.
  process.env.OPENCODE_MEMORY_ALLOW_CERT_EXEC = "1";
  mkdirSync(memoryRoot(), { recursive: true });
  repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
  // The escape target: a script OUTSIDE the memory root that records that it
  // ran. Every confinement case asserts this file never appears.
  evil = join(root, "evil.sh");
  evilRan = join(root, "evil-ran");
  writeFileSync(evil, `#!/bin/sh\ntouch '${evilRan}'\nexit 0\n`);
  resetState();
  resetSessionScopes();
  rememberSessionDir(SID, repo);
});

afterEach(() => {
  setRepoScope(null);
  resetSessionScopes();
  delete process.env.OPENCODE_MEMORY_DIR;
  delete process.env.OSI_LEAK_MARKER;
  delete process.env.OPENCODE_MEMORY_ALLOW_CERT_EXEC;
  removeStore(root);
});

function writeCert(name: string, body: string): string {
  writeFileSync(join(memoryRoot(), name), `#!/bin/sh\n${body}\n`);
  return name;
}

const PASS = "pass.sh";
const FAIL = "fail.sh";
const SLOW = "slow.sh";

function seedCerts(): void {
  writeCert(PASS, 'echo "premise holds"\nexit 0');
  writeCert(FAIL, 'echo "tree drifted"\nexit 1');
  writeCert(SLOW, "sleep 7");
}

function row(over: Partial<Memory>): Memory {
  return {
    ts: "2026-12-06T09:00:00.000Z",
    type: "decision",
    scope: "certs",
    content: "the deployment recipe holds",
    file: "x",
    index: 0,
    ...over,
  };
}

// Store-side seed: the day-file line shape load.ts parses, with the verify
// field and the tags it splits on commas.
function seedRow(m: Memory): void {
  const file = join(memoryRoot(), `${m.ts.split("T")[0]}.logfmt`);
  appendFileSync(
    file,
    formatLine({
      ts: m.ts,
      type: m.type,
      scope: m.scope,
      content: m.content,
      ...(m.verify ? { verify: m.verify } : {}),
      ...(m.tags ? { tags: m.tags.join(",") } : {}),
      status: m.status ?? "settled",
    }) + "\n",
  );
}

describe("runCertificate — outcomes", () => {
  test("a clean exit is VERIFIED with the script's own output", () => {
    seedCerts();
    const v = runCertificate(PASS, repo);
    expect(v).toEqual({
      stale: false,
      output: "premise holds",
      path: realpathSync(join(memoryRoot(), PASS)),
    });
  });

  test("a non-zero exit is STALE, quoting what the script said", () => {
    seedCerts();
    const v = runCertificate(FAIL, repo);
    expect(v?.stale).toBe(true);
    expect(v?.output).toContain("tree drifted");
  });

  portableTest(
    "a missing script fails open — the row renders plain, never STALE",
    () => {
      seedCerts();
      expect(runCertificate("nope.sh", repo)).toBeNull();
    },
  );

  portableTest(
    "a directory named as a certificate fails open — never a false STALE",
    () => {
      mkdirSync(join(memoryRoot(), "dir-cert"));
      expect(runCertificate("dir-cert", repo)).toBeNull();
    },
  );

  test("an overrun fails open at the cost gate", () => {
    seedCerts();
    expect(runCertificate(SLOW, repo)).toBeNull();
  });
});

describe("runCertificate — confinement and environment", () => {
  // A missing shell also yields null. Pin the refusal before execution.
  portableTest("a traversal path is refused and the script never runs", () => {
    expect(confineCertificateWithIdentity("../evil.sh")).toBeNull();
    expect(runCertificate("../evil.sh", repo)).toBeNull();
    expect(existsSync(evilRan)).toBe(false);
  });

  portableTest("an absolute path outside the store is refused", () => {
    expect(confineCertificateWithIdentity(evil)).toBeNull();
    expect(runCertificate(evil, repo)).toBeNull();
    expect(existsSync(evilRan)).toBe(false);
  });

  linkTest(
    "a symlink inside the store cannot launder a path outside it",
    () => {
      symlinkSync(evil, join(memoryRoot(), "link.sh"));
      expect(runCertificate("link.sh", repo)).toBeNull();
      expect(existsSync(evilRan)).toBe(false);
    },
  );

  test("the child env is minimal: REPO_DIR and PATH, nothing inherited", () => {
    process.env.OSI_LEAK_MARKER = "leaked";
    const envCert = writeCert("env.sh", "env");
    const v = runCertificate(envCert, repo);
    expect(v?.stale).toBe(false);
    expect(v?.output).toContain("REPO_DIR=");
    expect(v?.output).toContain("PATH=");
    expect(v?.output).not.toContain("OSI_LEAK_MARKER");
  });
});

describe("injection channel (selectRelevant)", () => {
  async function inject(m: Memory): Promise<string> {
    const sel = await selectRelevant(
      "deployment recipe",
      3,
      [m],
      undefined,
      undefined,
      { repoDir: repo },
    );
    return sel.block;
  }

  test("a passing certificate renders the marker and the vouch", async () => {
    seedCerts();
    const block = await inject(row({ verify: PASS, tags: [AUTO_CAPTURE_TAG] }));
    expect(block).toContain("[code-checked]");
    expect(block).toContain(VOUCH);
    expect(block).toContain("premise certificate:");
    expect(block).not.toContain("read-only");
  });

  test("F1: a failed certificate strips the inherited tag — no marker, no vouch", async () => {
    seedCerts();
    const block = await inject(
      row({
        verify: FAIL,
        // The shape capture writes on a row whose numeric claim agreed with
        // the tree: code-checked BEFORE any certificate ran.
        tags: [AUTO_CAPTURE_TAG, CODE_CHECKED_TAG],
      }),
    );
    expect(block).toContain("STALE (premise certificate failed)");
    expect(block).not.toContain("[code-checked]");
    expect(block).not.toContain(VOUCH);
    expect(block).not.toContain(VERIFIED_CAVEAT_BODY);
  });

  test("a failed certificate without a prior tag renders STALE, no vouch", async () => {
    seedCerts();
    const block = await inject(row({ verify: FAIL, tags: [AUTO_CAPTURE_TAG] }));
    expect(block).toContain("STALE (premise certificate failed)");
    expect(block).not.toContain("[code-checked]");
    expect(block).not.toContain(VOUCH);
  });

  portableTest(
    "an infrastructure failure fails open: the row renders plain",
    async () => {
      seedCerts();
      const block = await inject(
        row({ verify: "nope.sh", tags: [AUTO_CAPTURE_TAG] }),
      );
      expect(block).toContain("[unverified]");
      expect(block).not.toContain("STALE");
      expect(block).not.toContain("premise certificate:");
      expect(block).not.toContain(VOUCH);
    },
  );

  portableTest(
    "F2: a missing certificate fails open WITHOUT the inherited marker",
    async () => {
      seedCerts();
      const block = await inject(
        row({ verify: "nope.sh", tags: [AUTO_CAPTURE_TAG, CODE_CHECKED_TAG] }),
      );
      expect(block).toContain("[unverified]");
      expect(block).not.toContain("[code-checked]");
      expect(block).not.toContain(VOUCH);
      expect(block).not.toContain("STALE");
    },
  );

  portableTest(
    "F2: a refused certificate also strips the inherited marker",
    async () => {
      seedCerts();
      const block = await inject(
        row({
          verify: "../evil.sh",
          tags: [AUTO_CAPTURE_TAG, CODE_CHECKED_TAG],
        }),
      );
      expect(block).toContain("[unverified]");
      expect(block).not.toContain("[code-checked]");
      expect(block).not.toContain(VOUCH);
      expect(existsSync(evilRan)).toBe(false);
    },
  );

  portableTest(
    "a directory certificate renders the row plain — no false STALE",
    async () => {
      mkdirSync(join(memoryRoot(), "dir-cert"));
      const block = await inject(
        row({ verify: "dir-cert", tags: [AUTO_CAPTURE_TAG] }),
      );
      expect(block).toContain("[unverified]");
      expect(block).not.toContain("STALE");
      expect(block).not.toContain("(no output)");
    },
  );

  test("the verified suffix points at the certificate's absolute on-disk path", async () => {
    seedCerts();
    const block = await inject(row({ verify: PASS, tags: [AUTO_CAPTURE_TAG] }));
    expect(block).toContain(join(realpathSync(memoryRoot()), PASS));
  });

  test("the STALE line quotes the certificate's absolute on-disk path", async () => {
    seedCerts();
    const block = await inject(row({ verify: FAIL, tags: [AUTO_CAPTURE_TAG] }));
    expect(block).toContain(join(realpathSync(memoryRoot()), FAIL));
  });
});

describe("pull channel (contextualPull)", () => {
  async function pullText(): Promise<string> {
    const out = { output: "table_manager.save failed" };
    await contextualPull(
      {
        tool: "grep",
        args: { pattern: "table_manager.save" },
        sessionID: SID,
      },
      out,
      1200,
    );
    return out.output;
  }

  test("a passing certificate rides the pull tail with the vouch", async () => {
    seedCerts();
    seedRow(
      row({
        content: "use table_manager.save(config, opts) to persist",
        verify: PASS,
        tags: [AUTO_CAPTURE_TAG],
      }),
    );
    const text = await pullText();
    expect(text).toContain("[code-checked]");
    expect(text).toContain(VOUCH);
    expect(text).not.toContain("read-only");
  });

  test("F1: a failed certificate strips the inherited tag on the pull too", async () => {
    seedCerts();
    seedRow(
      row({
        content: "use table_manager.save(config, opts) to persist",
        verify: FAIL,
        tags: [AUTO_CAPTURE_TAG, CODE_CHECKED_TAG],
      }),
    );
    const text = await pullText();
    expect(text).toContain("STALE (premise certificate failed)");
    expect(text).not.toContain("[code-checked]");
    expect(text).not.toContain(VOUCH);
  });
});

describe("recall tool channel (memory_recall)", () => {
  function loadTool(): {
    execute: (args: unknown, ctx?: unknown) => Promise<{ content: string }>;
  } {
    const tools: Array<{
      name: string;
      execute: (args: unknown, ctx?: unknown) => Promise<{ content: string }>;
    }> = [];
    const editor = {
      add: (spec: (typeof tools)[number]) => tools.push(spec),
    } as unknown as ToolEditorLike;
    const deps = {
      toolIds: () => ({ sid: SID, call: "call-cert" }),
      bindSessionIdentity: async () => {},
      ownerlessWriter: () => null,
      refuseOwnerlessWrite: async () => ({ content: "" }),
      gateContext: () => ({}),
      sessions: {},
      noteHits: async () => {},
      contradictionSurface: true,
    } as unknown as ToolDeps;
    registerRecallTool(editor, deps);
    const tool = tools.find((t) => t.name === "memory_recall");
    if (!tool) throw new Error("memory_recall was not registered");
    return tool;
  }

  test("a passing certificate renders the marker and the vouch", async () => {
    seedCerts();
    seedRow(row({ verify: PASS, tags: [AUTO_CAPTURE_TAG] }));
    const { content } = await loadTool().execute({ limit: 5 }, {});
    expect(content).toContain("[code-checked]");
    expect(content).toContain(VOUCH);
    expect(content).not.toContain("read-only");
  });

  test("F1: a failed certificate strips the inherited tag on recall too", async () => {
    seedCerts();
    seedRow(
      row({
        verify: FAIL,
        tags: [AUTO_CAPTURE_TAG, CODE_CHECKED_TAG],
      }),
    );
    const { content } = await loadTool().execute({ limit: 5 }, {});
    expect(content).toContain("STALE (premise certificate failed)");
    expect(content).not.toContain("[code-checked]");
    expect(content).not.toContain(VOUCH);
  });
});

describe("write path — the choke point validates and persists verify (R1)", () => {
  function append(verify: string | undefined, content: string) {
    return appendMemory(
      {
        type: "decision",
        scope: "certs",
        content,
        sessionID: SID,
        ...(verify === undefined ? {} : { verify }),
      },
      { receipt: true },
    );
  }

  test("a confined, existing reference lands on disk and vouches end to end", async () => {
    seedCerts();
    const { line } = await append(PASS, "the deployment recipe holds");
    expect(line).toContain("verify=pass.sh");
    const rows = (await loadAll()).filter(
      (m) => m.content === "the deployment recipe holds",
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].verify).toBe(PASS);
    const rendered = certificatesFor(rows, repo);
    expect(rendered.get(rows[0])?.tags).toContain(CODE_CHECKED_TAG);
  });

  portableTest.skipIf(!canPlaceSymlink)(
    "a symlink to an outside file is refused at write time",
    async () => {
      symlinkSync(evil, join(memoryRoot(), "link.sh"));
      const { line } = await append("link.sh", "refused link");
      expect(line).not.toContain("verify=");
      const rows = await loadAll();
      expect(rows).toHaveLength(1);
      expect(rows[0].verify).toBeUndefined();
      expect(existsSync(evilRan)).toBe(false);
    },
  );

  portableTest(
    "a smuggled reference is refused: the row stores plain, never the token",
    async () => {
      seedCerts();
      mkdirSync(join(memoryRoot(), "adir"));
      const smuggled = [
        evil,
        "../evil.sh",
        "nope.sh",
        "adir",
        "pass.sh\u0000x",
        "",
      ];
      for (const [i, verify] of smuggled.entries()) {
        const { line } = await append(verify, `refused ${i}`);
        expect(line).not.toContain("verify=");
      }
      const rows = await loadAll();
      expect(rows).toHaveLength(smuggled.length);
      for (const r of rows) expect(r.verify).toBeUndefined();
      expect(existsSync(evilRan)).toBe(false);
    },
  );

  portableTest(
    "write-time validation is hygiene: delete the script, the render fails open",
    async () => {
      seedCerts();
      const { line } = await append(PASS, "the recipe held at write time");
      expect(line).toContain("verify=pass.sh");
      rmSync(join(memoryRoot(), PASS));
      const rows = (await loadAll()).filter((m) => m.verify);
      expect(rows).toHaveLength(1);
      expect(certificatesFor(rows, repo).size).toBe(0);
    },
  );
});

describe("producer — catalog: numeric-claim (the writer's source)", () => {
  function seedRepoConst(value: string): void {
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(
      join(repo, "src", "config.ts"),
      `export const VAT_BPS = ${value};\n`,
    );
  }

  const CONTENT = "the VAT rate constant VAT_BPS is 2150 basis points";

  test("an agreed claim materialises a certificate that vouches — and STALEs on drift", async () => {
    seedRepoConst("2150");
    const hit = claimVerdictFromContent(repo, CONTENT);
    expect(hit.verdict).toBe("agrees");
    const name = materializePremiseCertificate(repo, hit);
    expect(name).toBeTruthy();
    expect(existsSync(join(memoryRoot(), name!))).toBe(true);
    const { line } = await appendMemory(
      {
        type: "decision",
        scope: "certs",
        content: CONTENT,
        sessionID: SID,
        verify: name,
      },
      { receipt: true },
    );
    expect(line).toContain("verify=");
    expect(runCertificate(name!, repo)).toEqual({
      stale: false,
      output: "",
      path: realpathSync(join(memoryRoot(), name!)),
    });
    // drift: the literal changes
    seedRepoConst("9999");
    expect(runCertificate(name!, repo)?.stale).toBe(true);
    // drift: the declaration site is gone
    rmSync(join(repo, "src", "config.ts"));
    expect(runCertificate(name!, repo)?.stale).toBe(true);
  });

  portableTest(
    "a claim outside the catalog keeps the row plain — the writer refuses",
    () => {
      seedRepoConst("2150");
      expect(
        materializePremiseCertificate(repo, { verdict: "undecidable" }),
      ).toBeUndefined();
      expect(
        materializePremiseCertificate(undefined, {
          verdict: "agrees",
          ref: "VAT_BPS",
          claim: "2150",
        }),
      ).toBeUndefined();
    },
  );
});

describe("render cost — aggregate bound and per-render memo (R3)", () => {
  test("the aggregate budget bounds the fan-out; overspent rows render plain", () => {
    const runs = join(repo, "runs");
    writeFileSync(runs, "");
    const rows = [1, 2, 3].map((i) =>
      row({
        ts: `2026-12-06T09:00:0${i}.000Z`,
        verify: writeCert(`s${i}.sh`, `printf ${i} >> "$REPO_DIR/runs"`),
      }),
    );
    // Bill each actual shell invocation a fixed cost, independent of startup.
    const clock = spyOn(Date, "now").mockImplementation(
      () => readFileSync(runs).length * 4000,
    );
    try {
      const rendered = certificatesFor(rows, repo, undefined, 8000);
      expect(readFileSync(runs, "utf8")).toBe("12");
      for (const r of rows.slice(0, 2)) {
        expect(rendered.get(r)?.tags).toContain(CODE_CHECKED_TAG);
      }
      expect(rendered.has(rows[2])).toBe(false);
    } finally {
      clock.mockRestore();
    }
  });

  test("one render runs a shared certificate once; the next render re-derives", () => {
    const marker = join(root, "runs");
    writeCert("shared.sh", `echo x >> '${marker}'`);
    const rows = [
      row({ ts: "2026-12-06T09:00:01.000Z", verify: "shared.sh" }),
      row({ ts: "2026-12-06T09:00:02.000Z", verify: "shared.sh" }),
    ];
    expect(certificatesFor(rows, repo).size).toBe(2);
    // The memo: one execution for two rows naming the same content.
    expect(readFileSync(marker, "utf8").trim().split("\n")).toHaveLength(1);
    // Freshness: a verdict vouches the tree as of its run, so the next render
    // re-runs. A lifetime cache would vouch a premise the tree has drifted.
    certificatesFor(rows, repo);
    expect(readFileSync(marker, "utf8").trim().split("\n")).toHaveLength(2);
  });
});

describe("open-time integrity (R7)", () => {
  linkTest("an in-store symlink to a regular file still runs", () => {
    seedCerts();
    symlinkSync(join(memoryRoot(), PASS), join(memoryRoot(), "alias.sh"));
    expect(runCertificate("alias.sh", repo)).toEqual({
      stale: false,
      output: "premise holds",
      path: realpathSync(join(memoryRoot(), PASS)),
    });
  });

  // Keep a missing utility local to this case, including on CI.
  const missingTools = canRunShell && canPlaceSymlink && !hasSwapperTools();
  const hint = "The certificate swapper needs ln and rm on PATH.";
  const skipSwapper = missingTools && !process.env.GITHUB_ACTIONS;
  if (skipSwapper)
    console.warn(`[certificate tests] Skipping the swapper. ${hint}`);
  portableTest.skipIf(!canRunShell || !canPlaceSymlink || skipSwapper)(
    "a certificate swapped to an outside symlink mid-run never executes",
    async () => {
      if (missingTools) throw new Error(hint);
      const race = join(memoryRoot(), "race.sh");
      writeFileSync(race, "#!/bin/sh\necho benign\n");
      // The swapper's tick marker: one line per symlink placement, appended by
      // the swapper itself. Outside the memory root, so the store never sees it.
      const ticksFile = join(root, "swapper-ticks");
      const running = join(root, "swapper-running");
      writeFileSync(running, "");
      // A separate process races the store while this one runs the certificate:
      // the arch repro escaped on the third call when the check resolved a
      // regular inside file and the open consumed an outside symlink.
      const swapper = Bun.spawn({
        cmd: [
          "sh",
          "-ec",
          `while test -f "$4"; do
           rm -f "$1"
           ln -s "$2" "$1"
           test -L "$1"
           printf 'tick\\n' >> "$3"
           sleep 0.002
           rm -f "$1"
           printf '#!/bin/sh\\necho benign\\n' > "$1"
           sleep 0.002
         done`,
          "swapper",
          race,
          evil,
          ticksFile,
          running,
        ],
        env: swapperEnv(),
        stdout: "ignore",
        stderr: "ignore",
      });
      const lastTick = () =>
        existsSync(ticksFile)
          ? readFileSync(ticksFile, "utf8").lastIndexOf("tick\n")
          : -1;
      const deadline = Date.now() + 10_000;
      async function waitForTick(after: number) {
        while (lastTick() <= after) {
          if (swapper.exitCode !== null || Date.now() > deadline)
            throw new Error("Swapper failed to place a native symlink");
          await sleep(10);
        }
      }
      try {
        await waitForTick(-1);
        for (let i = 0; i < 20; i++) runCertificate("race.sh", repo);
        // A fast batch can finish entirely in the link phase. Observe the
        // benign script, then require a new link before the second batch.
        while (runCertificate("race.sh", repo)?.output !== "benign") {
          if (swapper.exitCode !== null || Date.now() > deadline)
            throw new Error("Swapper never exposed the benign certificate");
          await sleep(5);
        }
        await waitForTick(lastTick());
        for (let i = 0; i < 20; i++) runCertificate("race.sh", repo);
        await waitForTick(lastTick());
      } finally {
        // Git's sh.exe may launch another shell. Signal the loop itself.
        rmSync(running, { force: true });
        const timer = setTimeout(() => swapper.kill(), 2000);
        try {
          await swapper.exited;
        } finally {
          clearTimeout(timer);
        }
      }
      expect(swapper.exitCode).toBe(0);
      expect(existsSync(evilRan)).toBe(false);
    },
  );
});

describe("kill semantics (R8)", () => {
  test("a certificate that traps SIGTERM still dies at the gate", () => {
    // A cooperative kill would let the shell reach the final exit. Keep
    // the sleeper finite so that regression also returns a verdict.
    writeCert(
      "trap.sh",
      `trap '' TERM
echo armed > "$REPO_DIR/armed"
sleep 8
echo survived > "$REPO_DIR/survived"
exit 23`,
    );
    expect(runCertificate("trap.sh", repo)).toBeNull();
    expect(existsSync(join(repo, "armed"))).toBe(true);
    expect(existsSync(join(repo, "survived"))).toBe(false);
  });
});

describe("backgrounded children (file-backed stdio)", () => {
  test("a background stdout holder can outlive a verified render", async () => {
    // The parent can release the background writer only after the render
    // returns. A pipe would block that return until the writer gives up.
    for (const mode of ["direct", "render"]) {
      const name = `bg-${mode}.sh`;
      // Bun can wait for a pipe until the deadline and still return the
      // correct bytes. Check both descriptors while the shell owns them.
      writeCert(
        name,
        `echo premise holds
if [ -f /dev/stdout ]; then : > "$REPO_DIR/${mode}-file"; fi
if [ -c /dev/stderr ]; then : > "$REPO_DIR/${mode}-null"; fi
(
  i=0
  while [ "$i" -lt 200 ]; do
    i=$((i+1))
    if [ -f "$REPO_DIR/${mode}-release" ]; then
      : > "$REPO_DIR/${mode}-done"
      exit 0
    fi
    sleep 0.05
  done
  : > "$REPO_DIR/${mode}-stranded"
  : > "$REPO_DIR/${mode}-done"
) &
exit 0`,
      );
      const done = join(repo, `${mode}-done`);
      const m = row({ verify: name });
      const invoke = () =>
        mode === "direct"
          ? runCertificate(name, repo)
          : certificatesFor([m], repo).get(m)?.tags;
      let result: ReturnType<typeof invoke>;
      try {
        result = invoke();
        expect(existsSync(done)).toBe(false);
      } finally {
        writeFileSync(join(repo, `${mode}-release`), "");
      }
      const watchdog = AbortSignal.timeout(5000);
      while (!existsSync(done)) {
        if (watchdog.aborted)
          throw new Error(
            `${mode} background writer never acknowledged release`,
          );
        await sleep(10);
      }
      expect(existsSync(join(repo, `${mode}-file`))).toBe(true);
      expect(existsSync(join(repo, `${mode}-null`))).toBe(true);
      expect(existsSync(join(repo, `${mode}-stranded`))).toBe(false);
      if (mode === "direct") {
        expect(result).toEqual({
          stale: false,
          output: "premise holds",
          path: realpathSync(join(memoryRoot(), name)),
        });
      } else {
        expect(result).toEqual(expect.arrayContaining([CODE_CHECKED_TAG]));
      }
    }
  });
});

describe("operator opt-in gate (OPENCODE_MEMORY_ALLOW_CERT_EXEC)", () => {
  test("a generated, saved certificate vouches under opt-in and renders plain without it", async () => {
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(
      join(repo, "src", "config.ts"),
      "export const VAT_BPS = 2150;\n",
    );
    const hit = claimVerdictFromContent(
      repo,
      "the VAT rate constant VAT_BPS is 2150 basis points",
    );
    expect(hit.verdict).toBe("agrees");
    const name = materializePremiseCertificate(repo, hit);
    expect(name).toBeTruthy();
    const { line } = await appendMemory(
      {
        type: "decision",
        scope: "certs",
        content: "the VAT rate constant VAT_BPS is 2150 basis points",
        sessionID: SID,
        verify: name,
      },
      { receipt: true },
    );
    expect(line).toContain("verify=");
    const rows = (await loadAll()).filter((m) => m.verify);
    expect(rows).toHaveLength(1);
    // The batch render path runs the certificate and the row earns the badge.
    const rendered = certificatesFor(rows, repo);
    expect(rendered.get(rows[0])?.tags).toContain(CODE_CHECKED_TAG);
    // The opt-in is read per call: flip it off and the same rows render
    // plain — the certificate never runs, the badge never attaches.
    delete process.env.OPENCODE_MEMORY_ALLOW_CERT_EXEC;
    expect(certificatesFor(rows, repo).size).toBe(0);
  });

  portableTest("default off: the certificate never runs, on any path", () => {
    delete process.env.OPENCODE_MEMORY_ALLOW_CERT_EXEC;
    // A missing shell could also yield a null result. Check the gate directly.
    expect(allowCertExec()).toBe(false);
    seedCerts();
    const marker = join(root, "gate-ran");
    writeCert("gate.sh", `touch '${marker}'\nexit 0`);
    expect(runCertificate("gate.sh", repo)).toBeNull();
    expect(certificatesFor([row({ verify: "gate.sh" })], repo).size).toBe(0);
    expect(existsSync(marker)).toBe(false);
  });
});

describe("certificatesFor — fail-open contract", () => {
  portableTest(
    "a fail-open row that carried the tag is returned with it stripped",
    () => {
      seedCerts();
      const m = row({
        verify: "nope.sh",
        tags: [AUTO_CAPTURE_TAG, CODE_CHECKED_TAG],
      });
      const map = certificatesFor([m], repo);
      expect(map.size).toBe(1);
      expect(map.get(m)?.tags).toEqual([AUTO_CAPTURE_TAG]);
      expect(map.get(m)?.content).toBe(m.content);
    },
  );

  portableTest("a fail-open row without the tag stays out of the map", () => {
    seedCerts();
    const m = row({ verify: "nope.sh", tags: [AUTO_CAPTURE_TAG] });
    expect(certificatesFor([m], repo).size).toBe(0);
  });
});

describe("compaction anchor channel (compactionAnchor)", () => {
  test("a failed certificate rides the anchor as STALE, marker stripped", async () => {
    seedCerts();
    seedRow(row({ verify: FAIL, tags: [AUTO_CAPTURE_TAG, CODE_CHECKED_TAG] }));
    const block = await compactionAnchor(12, SID);
    expect(block).toContain("STALE (premise certificate failed)");
    expect(block).not.toContain("[code-checked]");
  });

  test("a passing certificate rides the anchor vouched", async () => {
    seedCerts();
    seedRow(row({ verify: PASS, tags: [AUTO_CAPTURE_TAG] }));
    const block = await compactionAnchor(12, SID);
    expect(block).toContain("[code-checked]");
    expect(block).toContain("premise certificate:");
  });
});

describe("frontier channel (systemDigest)", () => {
  async function frontierText(): Promise<string> {
    const output: TransformOutput = { system: [] };
    await systemDigest({ sessionID: SID }, output);
    return output.system.join("\n");
  }

  test("a failed certificate rides the frontier as STALE, marker stripped", async () => {
    seedCerts();
    seedRow(
      row({
        verify: FAIL,
        tags: [AUTO_CAPTURE_TAG, CODE_CHECKED_TAG],
        status: "open",
      }),
    );
    const block = await frontierText();
    expect(block).toContain("STALE (premise certificate failed)");
    expect(block).not.toContain("[code-checked]");
  });

  test("a passing certificate rides the frontier vouched", async () => {
    seedCerts();
    seedRow(row({ verify: PASS, tags: [AUTO_CAPTURE_TAG], status: "open" }));
    const block = await frontierText();
    expect(block).toContain("[code-checked]");
    expect(block).toContain("premise certificate:");
  });

  test("a budget the header alone exhausts skips certificate execution", async () => {
    const ran = join(root, "cert-ran");
    writeFileSync(
      join(memoryRoot(), "record.sh"),
      `#!/bin/sh\ntouch '${ran}'\nexit 0\n`,
    );
    seedRow(row({ verify: "record.sh", status: "open" }));
    const output: TransformOutput = { system: [] };
    await systemDigest({ sessionID: SID }, output, { frontierBudget: 10 });
    const block = output.system.join("\n");
    expect(block).toContain("## Open threads (frontier)");
    expect(block).toContain("open thread omitted");
    expect(existsSync(ran)).toBe(false);
  });
});
