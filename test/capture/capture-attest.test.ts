import { describe, expect, test } from "bun:test";
import {
  corroboratedKeyword,
  guidedAttestation,
  ledgerText,
  statesValue,
  withholdUngroundedGuidance,
} from "../../src/capture/attest.ts";

describe("ledger attestation", () => {
  test("the ledger renders tool, command and target, and skips junk", () => {
    expect(
      ledgerText([
        { tool: "Bash", cmd: "Bun Test", arg: "src/App.test.ts" },
        null as never,
        { tool: 1 } as never,
        { tool: "  " },
        { tool: "read" },
      ]),
    ).toBe("bash bun test src/app.test.ts read");
  });
  test("tool output never enters the haystack", () => {
    const ledger = ledgerText([{ tool: "read", arg: "src/pricing.ts" }]);
    expect(ledger).not.toContain("docs");
    expect(ledger).not.toContain("stale");
  });
  test("a term must match a whole word or path segment", () => {
    const ledger = ledgerText([{ tool: "bash", cmd: "bun run lint" }]);
    expect(corroboratedKeyword(["run"], ledger)).toBe("run");
    expect(corroboratedKeyword(["un"], ledger)).toBeNull();
    expect(corroboratedKeyword(["lin"], ledger)).toBeNull();
    expect(corroboratedKeyword(["bun-run"], ledger)).toBeNull();
    const paths = ledgerText([{ tool: "read", arg: "src/pricing_test.ts" }]);
    expect(corroboratedKeyword(["test"], paths)).toBeNull();
    expect(corroboratedKeyword(["pricing_test"], paths)).toBe("pricing_test");
  });
  test("short keywords and an empty ledger attest nothing", () => {
    expect(corroboratedKeyword(["go"], "go test ./go")).toBeNull();
    expect(corroboratedKeyword(["bun"], "")).toBeNull();
    expect(corroboratedKeyword([], "bun test")).toBeNull();
    expect(corroboratedKeyword(undefined, "bun test")).toBeNull();
    expect(corroboratedKeyword([7 as never], "bun test")).toBeNull();
  });
  test("a stated number is a value", () => {
    expect(statesValue("the rate is 8.25 percent")).toBe(true);
    expect(statesValue("trust the code over the docs")).toBe(false);
  });
  test("a guided row is kept on a value, a ledger hit, or nothing to check", () => {
    const base = {
      type: "preference",
      scope: "docs",
      content: "Documentation may contain stale behavior claims.",
    };
    expect(
      guidedAttestation(
        { ...base, guided: true, original: "The rate is 8.25 percent." },
        "",
      ),
    ).toEqual({ attested: true, via: "value" });
    expect(
      guidedAttestation(
        { ...base, guided: true, kw: ["bun", "npm"] },
        ledgerText([{ tool: "bash", cmd: "bun test" }]),
      ),
    ).toEqual({ attested: true, via: "ledger" });
    expect(
      guidedAttestation(
        { ...base, guided: true, claim: "8.25" },
        "",
        "The rate is 8.25.",
      ),
    ).toEqual({ attested: true, via: "value" });
    expect(guidedAttestation({ ...base, guided: true }, "bun test")).toEqual({
      attested: true,
      via: "undecidable",
    });
    expect(
      guidedAttestation({ ...base, guided: true, kw: ["docs"] }, ""),
    ).toEqual({ attested: true, via: "undecidable" });
    expect(guidedAttestation({ ...base, kw: ["bun"] }, "bun test")).toEqual({
      attested: true,
      via: "undecidable",
    });
  });
  test.each([
    ["47", "147", false],
    ["47", "47_000", false],
    ["47", "−47", false],
    ["0x47", "0x83", false],
    ["1.4.4", "1.4.3", false],
    ["1.4.4", "1.4.4", true],
    ["127.0.0.2", "127.0.0.1", false],
    ["v47", "v83", false],
    ["v83", "v83", true],
    ["5000", "5,000", true],
    ["5,000", "5000", true],
    ["$47", "4700%", false],
    ["$ 0.47", "47%", false],
    ["47%", "$ 0.47", false],
    ["4700%", "€ 47", false],
    ["£47", "£ 47", true],
    ["47", "47\u202f000", false],
    ["47000", "47\u00a0000", true],
    ["47 percent", "47\u00a0percent", true],
    ["1.4.4-beta.1", "1.4.4-beta.2", false],
    ["1.4.4+rc.1", "1.4.4+rc.2", false],
    ["30", "30s", true],
    ["30ms", "30s", false],
    ["10MB", "10 MB", true],
    ["8.25%", "8.25\npercent", true],
    ["1..47", "1..83", false],
    ["47", "-47", false],
    ["47", "47.5", false],
    ["47", "47%", false],
    ["47", "47,000", false],
    ["47", "v47", false],
    ["47", "47", true],
    ["0.025", "2.5 percent", true],
    ["2.5%", "0.025", true],
    ["9007199254740993", "9007199254740992", false],
  ] as const)(
    "check the whole claim %s against %s even with a ledger hit",
    (claim, stated, supported) => {
      const candidate = {
        type: "context",
        scope: "run",
        content: "Use bun for builds.",
        guided: true,
        claim,
        kw: ["bun"],
      };
      expect(
        guidedAttestation(candidate, "bun test", `The limit is ${stated}.`)
          .attested,
      ).toBe(supported);
    },
  );
  test("a real quote cannot vouch for extra numbers or a partial literal", () => {
    const row = {
      type: "context",
      scope: "run",
      content: "Set the limit to 47.",
      guided: true,
      original: "47",
      claim: "47",
    };
    expect(guidedAttestation(row, "", "Use 147.").attested).toBe(false);
    expect(
      guidedAttestation(
        {
          ...row,
          original: "Use 47%.",
          content: "Percent for LABEL must be 47%.",
        },
        "",
        "Use 47%.",
      ).attested,
    ).toBe(false);
    expect(
      guidedAttestation(
        { ...row, original: "Use 83." },
        "",
        "Use 83. Keep 47 retries.",
      ).attested,
    ).toBe(false);
    expect(
      guidedAttestation({ ...row, content: "Use 47 and 83." }, "", "Use 47.")
        .attested,
    ).toBe(false);
    expect(
      guidedAttestation({ ...row, original: undefined }, "", "").attested,
    ).toBe(false);
  });
  test("a guided row naming nothing the session used is refused", () => {
    expect(
      guidedAttestation(
        {
          type: "preference",
          scope: "docs",
          content:
            "In this repository, src module invariants are authoritative over docs/ARCHITECTURE.md.",
          guided: true,
          original: "Trust the code's invariants over the docs.",
          kw: ["docs", "ARCHITECTURE.md", "stale"],
        },
        ledgerText([
          { tool: "read", arg: "src/pricing.ts" },
          { tool: "bash", cmd: "bun test", arg: "src/pricing.test.ts" },
        ]),
      ),
    ).toEqual({ attested: false });
  });
  test("withholding clears the grant and its fields, and keeps the prose", () => {
    const refused = {
      type: "preference",
      scope: "docs",
      content: "Documentation may contain stale behavior claims.",
      guided: true,
      original: "Trust the code over the docs.",
      ref: "ARCHITECTURE",
      claim: "stale",
      klass: "behavior" as const,
      kw: ["docs"],
    };
    const kept = {
      type: "context",
      scope: "pricing",
      content: "The sales tax rate is 8.25 percent.",
      guided: true,
      original: "The sales tax rate is 8.25 percent.",
    };
    const rows = withholdUngroundedGuidance(
      [refused, kept],
      "bun test",
      kept.original,
    );
    expect(rows).toBe(1);
    expect(refused.guided).toBe(false);
    expect(refused.original).toBeUndefined();
    expect(refused.ref).toBeUndefined();
    expect(refused.claim).toBeUndefined();
    expect(refused.klass).toBeUndefined();
    expect(refused.content).toBe(
      "Documentation may contain stale behavior claims.",
    );
    expect(kept.guided).toBe(true);
    expect(kept.original).toBe("The sales tax rate is 8.25 percent.");
  });
  test("a verbatim rule survives without the model's incomplete spec", () => {
    const original = "LABEL must be 83.";
    const rule = {
      type: "context",
      scope: "run",
      content: original,
      original,
      guided: true,
      klass: "spec" as const,
      ref: "LABEL",
    };
    expect(withholdUngroundedGuidance([rule], "", original)).toBe(1);
    expect(rule.klass).toBeUndefined();
    expect(rule.ref).toBeUndefined();
    expect(rule.guided).toBe(true);
    expect(rule.original).toBe(original);
  });
  test("a substring cannot turn a prohibition into guidance", () => {
    const original = "set MAX_RETRIES to 47.";
    const rule = {
      type: "context",
      scope: "run",
      content: original,
      original,
      guided: true,
      klass: "spec" as const,
      ref: "MAX_RETRIES",
      claim: "47",
    };
    withholdUngroundedGuidance([rule], "", "Do not " + original);
    expect(rule.guided).toBe(false);
    expect(rule.original).toBeUndefined();
  });
  test("junk input yields no refusals", () => {
    expect(withholdUngroundedGuidance([], "", "")).toBe(0);
    expect(
      withholdUngroundedGuidance(
        [{ type: "context", scope: "a", content: "x", kw: [null as never] }],
        "",
        "",
      ),
    ).toBe(0);
  });
});
