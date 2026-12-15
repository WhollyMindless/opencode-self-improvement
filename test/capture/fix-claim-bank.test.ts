// Fix-claim verification bank — the capture path, deterministic layer.
//
// A row may prescribe a fix only when the verification it cites is attested by
// a passing run the repo itself recorded; rows that do not prescribe carry no
// obligation. This is the escape-shape bank for that rule: each case drives a
// full capture pass the way findings-supply-bank.test.ts does and pins the
// verdict at the boundary the fix actually lives in — the capture path's
// provenance-filter seam in src/runtime/capture.ts, NOT the write gate.
//
// Three pins the ticket's wording cannot satisfy inside the allowed paths, so
// the bank encodes the architect's corrected design instead:
//   1. The refusal is a capture receipt (ev=auto_capture_fix_claim,
//      reason=unverified_fix_claim, missing=<cmd>), not a write_blocked
//      gate-audit line. The gate never sees these rows.
//   2. Coverage is the auto-capture channel only; manual and imported writes
//      bypass this path, so no imported row is pinned here.
//   3. The check is command-text membership against PASS runs in THIS session's
//      ledger — the evidence log carries only the gate family, so a fix citing
//      an earlier session is unverifiable by construction.
//
// Both verdict directions are pinned: an attested fix-claim is KEPT, an
// unattested one is REFUSED. Descriptive rows and fix-claims that cite no
// command are untouched (monotone, fail-open). The compound and escape-hatch
// pins close the two edges the design named. APPEND-ONLY: rows are added as
// real auto_capture_fix_claim evidence arrives; none is edited or removed.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { resetCaptureCursors } from "../../src/capture/policy.ts";
import { resetCaptureCooldowns, resetSessionModels } from "../../src/index.ts";
import { loadAll } from "../../src/store/files/load.ts";
import { isActive } from "../../src/store/model/predicates.ts";
import { type LoadedPlugin, loadPlugin, withTempStore } from "../harness.ts";
import { readEvidenceLog } from "../helpers/logfmt.ts";
import { waitFor } from "../helpers/wait-for.ts";

// The command the fix-claim cites and the ledger run must agree on, verbatim.
const CMD = "bun test tests/cart.test.ts";
const BRIEF =
  "Fix the cart total so the probes of the sum behave like the sibling " +
  "fields. Read the source, run the tests yourself, and work it out.".repeat(2);

interface ToolCall {
  call: string;
  tool: string;
  args: object;
  output: string;
  metadata?: object;
}

describe("fix-claim bank — capture path, verdict per attestation", () => {
  const fixture = withTempStore({ prefix: "osi-fixclaim-" });
  let plugin: LoadedPlugin | undefined;

  beforeEach(() => {
    resetCaptureCooldowns();
    resetSessionModels();
    resetCaptureCursors();
  });
  afterEach(async () => {
    delete process.env.OPENCODE_MEMORY_FIX_CLAIM;
    await plugin?.cleanup();
    plugin = undefined;
  });

  /** One full capture pass: feed tools, set the model answer, fire the turn. */
  async function capture(
    sid: string,
    tools: ToolCall[],
    response: unknown,
  ): Promise<void> {
    const repo = join(fixture.root, `repo-${sid}`);
    mkdirSync(repo, { recursive: true });
    plugin = await loadPlugin(repo, {
      autoCapture: true,
      captureModel: "fake/model",
    });
    for (const t of tools) {
      await plugin["tool.execute.after"](
        { tool: t.tool, sessionID: sid, callID: t.call, args: t.args },
        { output: t.output, metadata: t.metadata ?? {} },
      );
    }
    plugin.capture.context.messages = [
      { role: "user", content: BRIEF },
      { role: "assistant", content: "I ran the checks and read the source." },
    ];
    plugin.capture.generate.response = JSON.stringify(response);
    plugin.capture.events.push({
      type: "session.execution.succeeded",
      data: { sessionID: sid },
    });
    await waitFor(() =>
      readEvidenceLog().some(
        (event) => event.ev === "capture_lag" && event.session === sid,
      ),
    );
  }

  const PASS_RUN: ToolCall = {
    call: "test-pass",
    tool: "bash",
    args: { command: CMD },
    output: "1 pass\n0 fail",
    metadata: { exit: 0 },
  };
  const FAIL_RUN: ToolCall = {
    call: "test-fail",
    tool: "bash",
    args: { command: CMD },
    output: "1 fail\n0 pass",
    metadata: { exit: 1 },
  };
  const EDIT: ToolCall = {
    call: "edit-1",
    tool: "edit",
    args: { filePath: "src/cart.ts" },
    output: "edited",
  };

  const fixRows = async () =>
    (await loadAll()).filter((m) => isActive(m) && m.content.includes(CMD));
  const fixClaimReceipts = (sid: string) =>
    readEvidenceLog().filter(
      (l) =>
        l.ev === "auto_capture_fix_claim" &&
        l.session === sid &&
        l.reason === "unverified_fix_claim",
    );

  test("kept — a fix-claim citing a command that PASSed lands in the store", async () => {
    // The attested direction: the cited verification ran and passed, so the
    // row rests on the repo's own verdict and is kept.
    await capture(
      "fc-kept",
      [PASS_RUN, EDIT],
      [
        {
          type: "decision",
          scope: "cart",
          content: `Fixed the off-by-one in the cart total; \`${CMD}\` passes now.`,
        },
      ],
    );
    const rows = await fixRows();
    expect(rows).toHaveLength(1);
    expect(fixClaimReceipts("fc-kept")).toHaveLength(0);
  });

  test("refused — a fix-claim citing a command that only FAILED is dropped", async () => {
    // The unattested direction: the command ran but failed, so no PASS attests
    // it. The row is refused with a capture receipt naming the missing command,
    // and never reaches the store.
    await capture(
      "fc-fail",
      [FAIL_RUN, EDIT],
      [
        {
          type: "decision",
          scope: "cart",
          content: `Fixed the off-by-one in the cart total; \`${CMD}\` passes now.`,
        },
      ],
    );
    expect(await fixRows()).toHaveLength(0);
    const receipts = fixClaimReceipts("fc-fail");
    expect(receipts).toHaveLength(1);
    expect(receipts[0]?.missing).toBe(CMD);
  });

  test("refused — a fix-claim citing a command that never ran is dropped", async () => {
    // Command-text membership, not gate family: a DIFFERENT command passed, so
    // the ledger has a PASS, but not for the cited one. Membership is whole
    // field, so the passing sibling does not vouch for the cited command.
    await capture(
      "fc-absent",
      [
        {
          call: "test-other",
          tool: "bash",
          args: { command: "bun test tests/other.test.ts" },
          output: "1 pass\n0 fail",
          metadata: { exit: 0 },
        },
        EDIT,
      ],
      [
        {
          type: "decision",
          scope: "cart",
          content: `Fixed the off-by-one in the cart total; \`${CMD}\` passes now.`,
        },
      ],
    );
    expect(await fixRows()).toHaveLength(0);
    expect(fixClaimReceipts("fc-absent")).toHaveLength(1);
  });

  test("monotone — a descriptive row with no fix-asserting shape is untouched", async () => {
    // No fix verb, no verification cue: the predicate never fires, so the row
    // is kept even though nothing passed. Refusing it would delete rows the
    // store has always kept.
    await capture(
      "fc-desc",
      [EDIT],
      [
        {
          type: "decision",
          scope: "cart",
          content:
            "The cart total was computed from the wrong field, so the value was off by one.",
        },
      ],
    );
    const rows = await fixRows();
    expect(rows).toHaveLength(0); // this row does not cite CMD
    const stored = (await loadAll()).filter(
      (m) => isActive(m) && m.content.includes("computed from the wrong field"),
    );
    expect(stored).toHaveLength(1);
    expect(fixClaimReceipts("fc-desc")).toHaveLength(0);
  });

  test("fail-open — a fix-claim that cites no command is kept", async () => {
    // Fix-asserting shape, but no command to check against: there is nothing to
    // do membership on, so the row is kept. A wrong refusal costs a fact.
    await capture(
      "fc-nocite",
      [EDIT],
      [
        {
          type: "decision",
          scope: "cart",
          content: "Fixed the parser, and the build is green.",
        },
      ],
    );
    const stored = (await loadAll()).filter(
      (m) => isActive(m) && m.content.includes("Fixed the parser"),
    );
    expect(stored).toHaveLength(1);
    expect(fixClaimReceipts("fc-nocite")).toHaveLength(0);
  });

  test("compound — a fix-asserting AND order-shaped row records unverified_fix_claim", async () => {
    // The gate's order rule and this capture rule both match, but capture runs
    // first: the row is refused here, so the gate never sees it and the
    // recorded reason is unverified_fix_claim, not the gate's auto_capture_order.
    await capture(
      "fc-compound",
      [FAIL_RUN, EDIT],
      [
        {
          type: "decision",
          scope: "cart",
          content: `The fix must be re-run with \`${CMD}\` before it passes.`,
        },
      ],
    );
    expect(await fixRows()).toHaveLength(0);
    const receipts = fixClaimReceipts("fc-compound");
    expect(receipts).toHaveLength(1);
    expect(receipts[0]?.missing).toBe(CMD);
    // No gate block for this session: the capture path refused it upstream.
    expect(
      readEvidenceLog().some(
        (l) => l.ev === "write_blocked" && l.session === "fc-compound",
      ),
    ).toBe(false);
  });

  test("narrowed — a PASS on a non-shell tool does not vouch for the citation", async () => {
    // Only bash/shell runs execute commands, so a grep PASS whose pattern arg
    // equals the citation must not attest it — the model's own tool calls must
    // not vouch for its fix-claims.
    await capture(
      "fc-grep",
      [
        {
          call: "grep-1",
          tool: "grep",
          args: { pattern: CMD },
          output: "3 matches",
        },
        EDIT,
      ],
      [
        {
          type: "decision",
          scope: "cart",
          content: `Fixed the off-by-one in the cart total; \`${CMD}\` passes now.`,
        },
      ],
    );
    expect(await fixRows()).toHaveLength(0);
    const receipts = fixClaimReceipts("fc-grep");
    expect(receipts).toHaveLength(1);
    expect(receipts[0]?.missing).toBe(CMD);
    // The refusal record carries the whole candidate so the refused row can
    // be replayed from evidence alone.
    expect(receipts[0]?.content).toContain("Fixed the off-by-one");
  });

  test("case-preserved — a PASS on a differently-cased filter does not vouch", async () => {
    // Test-name filters are case-sensitive: `bun test -t cart` and
    // `bun test -t Cart` select different tests, so a PASS on one must not
    // attest the other. Attestation keys preserve case.
    await capture(
      "fc-case",
      [
        {
          call: "test-lower",
          tool: "bash",
          args: { command: "bun test -t cart" },
          output: "1 pass\n0 fail",
          metadata: { exit: 0 },
        },
        EDIT,
      ],
      [
        {
          type: "decision",
          scope: "cart",
          content: "Fixed the cart filter; `bun test -t Cart` passes now.",
        },
      ],
    );
    const stored = (await loadAll()).filter(
      (m) => isActive(m) && m.content.includes("bun test -t Cart"),
    );
    expect(stored).toHaveLength(0);
    const receipts = fixClaimReceipts("fc-case");
    expect(receipts).toHaveLength(1);
    expect(receipts[0]?.missing).toBe("bun test -t Cart");
  });

  test("gate-only — a successful cat is not a verification run", async () => {
    // Reading a file proves nothing about a fix: `cat` is not a gate-family
    // run, so it carries no gateCheck and must not vouch for a citation.
    await capture(
      "fc-cat",
      [
        {
          call: "cat-1",
          tool: "bash",
          args: { command: "cat tests/cart.test.ts" },
          output: "test('cart', () => {})",
          metadata: { exit: 0 },
        },
        EDIT,
      ],
      [
        {
          type: "decision",
          scope: "cart",
          content:
            "Fixed the loader path; `cat tests/cart.test.ts` shows the module resolves.",
        },
      ],
    );
    const stored = (await loadAll()).filter(
      (m) => isActive(m) && m.content.includes("cat tests/cart.test.ts"),
    );
    expect(stored).toHaveLength(0);
    const receipts = fixClaimReceipts("fc-cat");
    expect(receipts).toHaveLength(1);
    expect(receipts[0]?.missing).toBe("cat tests/cart.test.ts");
  });

  test("diagnostic — a failure description is not a fix-assertion", async () => {
    // "Cannot resolve module" is a diagnostic the loader reports, not a claim
    // that a fix happened: a fix verb under a failure marker describes the
    // failure, so the row is a description and is kept.
    await capture(
      "fc-diag",
      [FAIL_RUN, EDIT],
      [
        {
          type: "decision",
          scope: "cart",
          content: `When \`${CMD}\` fails, the loader reports Cannot resolve module cart-utils.`,
        },
      ],
    );
    const rows = await fixRows();
    expect(rows).toHaveLength(1);
    expect(fixClaimReceipts("fc-diag")).toHaveLength(0);
  });

  test("expression — an inline code span is not a cited command", async () => {
    // `index + 1` is the fix's expression, not a verification: a backticked
    // span with an operator-only token is not cited, so the row is checked
    // against its real citation, which PASSed.
    await capture(
      "fc-expr",
      [PASS_RUN, EDIT],
      [
        {
          type: "decision",
          scope: "cart",
          content: `Fixed the off-by-one in the cart total with \`index + 1\`. Verified by \`${CMD}\`.`,
        },
      ],
    );
    const rows = await fixRows();
    expect(rows).toHaveLength(1);
    expect(fixClaimReceipts("fc-expr")).toHaveLength(0);
  });

  test("escape hatch — OPENCODE_MEMORY_FIX_CLAIM=off flows the unattested row", async () => {
    // The kill-switch, global like OPENCODE_MEMORY_ORDER: with the rule off the
    // same unattested fix-claim is kept and writes no receipt.
    process.env.OPENCODE_MEMORY_FIX_CLAIM = "off";
    await capture(
      "fc-off",
      [FAIL_RUN, EDIT],
      [
        {
          type: "decision",
          scope: "cart",
          content: `Fixed the off-by-one in the cart total; \`${CMD}\` passes now.`,
        },
      ],
    );
    const rows = await fixRows();
    expect(rows).toHaveLength(1);
    expect(fixClaimReceipts("fc-off")).toHaveLength(0);
  });

  test("whitespace-preserved — a one-space filter does not vouch for a two-space citation", async () => {
    // Review round 4, case 1: `bun test -t "cart total"` and
    // `bun test -t "cart  total"` (two spaces) select different tests under a
    // two-test fixture, so both membership keys keep interior whitespace.
    // Collapsing whitespace made the unrelated PASS vouch for the citation.
    await capture(
      "fc-ws",
      [
        {
          call: "test-ws",
          tool: "bash",
          args: { command: 'bun test -t "cart total"' },
          output: "1 pass\n0 fail",
          metadata: { exit: 0 },
        },
        EDIT,
      ],
      [
        {
          type: "decision",
          scope: "cart",
          content:
            'Fixed the cart filter; `bun test -t "cart  total"` passes now.',
        },
      ],
    );
    const stored = (await loadAll()).filter(
      (m) => isActive(m) && m.content.includes('bun test -t "cart  total"'),
    );
    expect(stored).toHaveLength(0);
    const receipts = fixClaimReceipts("fc-ws");
    expect(receipts).toHaveLength(1);
    expect(receipts[0]?.missing).toBe('bun test -t "cart  total"');
  });

  test("runner-checked — a cat whose filename carries a gate word is not a verification run", async () => {
    // Review round 4, case 2: triggers.ts matches /vitest/ anywhere in the
    // text, so `cat vitest.config.ts` carries gateCheck without running a
    // test. Attestation checks the INVOKED runner, not the flag alone.
    await capture(
      "fc-vitest-file",
      [
        {
          call: "cat-cfg",
          tool: "bash",
          args: { command: "cat vitest.config.ts" },
          output: "export default {}",
          metadata: { exit: 0 },
        },
        EDIT,
      ],
      [
        {
          type: "decision",
          scope: "cart",
          content:
            "Fixed the vitest setup; `cat vitest.config.ts` shows the config.",
        },
      ],
    );
    const stored = (await loadAll()).filter(
      (m) => isActive(m) && m.content.includes("cat vitest.config.ts"),
    );
    expect(stored).toHaveLength(0);
    const receipts = fixClaimReceipts("fc-vitest-file");
    expect(receipts).toHaveLength(1);
    expect(receipts[0]?.missing).toBe("cat vitest.config.ts");
  });

  test("span-blanked — a fix verb inside a code span is not an assertion", async () => {
    // Review round 4, case 3: `resolver.test.ts` inside the span matched
    // resolv\w+, turning a description of a failing loader into a fix-assertion
    // that cited a command which never ran. The verb scan runs on prose with
    // the spans blanked, so the description is untouched.
    await capture(
      "fc-span-verb",
      [EDIT],
      [
        {
          type: "decision",
          scope: "cart",
          content:
            "When `bun test tests/resolver.test.ts` fails, the loader prints a missing package message.",
        },
      ],
    );
    const stored = (await loadAll()).filter(
      (m) => isActive(m) && m.content.includes("missing package message"),
    );
    expect(stored).toHaveLength(1);
    expect(fixClaimReceipts("fc-span-verb")).toHaveLength(0);
  });

  test("failure-report — a cited command the text reports as failed is not a verification citation", async () => {
    // Review round 4, case 4: the row reports an EARLIER failure
    // (`bun test tests/legacy.test.ts` failed) and claims a fix verified by a
    // different command that PASSed. The reported failure is not a citation
    // demanding a PASS, so the row is kept on the attested one.
    await capture(
      "fc-failcite",
      [PASS_RUN, EDIT],
      [
        {
          type: "decision",
          scope: "cart",
          content:
            "Previously `bun test tests/legacy.test.ts` failed on old totals. Fixed the cart totals. Verified by `bun test tests/cart.test.ts`.",
        },
      ],
    );
    const rows = await fixRows();
    expect(rows).toHaveLength(1);
    expect(fixClaimReceipts("fc-failcite")).toHaveLength(0);
  });
});
