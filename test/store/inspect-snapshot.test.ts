import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  inspectBytes,
  inspectSnapshot,
} from "../../scripts/inspect-snapshot.ts";
import { formatLine } from "../../src/core/logfmt/format.ts";
import { removeStore } from "../helpers/remove-store.ts";

const header = "ts=2026-12-01T02:03:04.567Z type=learning scope=demo";
const first = header + ' content="private example" repo=private-project\n';
const second = first.replace("04.567", "05.567");
const digest = (text: string) =>
  createHash("sha256").update(text).digest("hex");
const inspect = (text: string, hash?: string) =>
  inspectBytes(Buffer.from(text), hash);

test("accepts writer escapes, legacy paths, appended fields, CRLF and a literal replacement character", () => {
  const encoded = formatLine({
    ts: "2026-12-01T02:03:04Z",
    type: "context",
    scope: "legacy",
    content: 'text "quoted" with \n and C:\\apps\\ \uFFFD',
  });
  const legacy = header + ' content="use C:\\new folder\\test"';
  for (const line of [legacy, encoded + " reason=human_edit", first.trim()]) {
    expect(inspect(line + "\r\n")).toEqual({
      status: "well_formed",
      integrity: "unverified",
    });
  }
});

test("checks original bytes and reports physical line numbers without exposing row data", () => {
  const truncated = Buffer.concat([
    Buffer.from(first + "\n" + header + " content="),
    Buffer.from([0xe2, 0x82, 10]),
  ]);
  expect(inspectBytes(truncated)).toEqual({
    status: "invalid",
    reason: "invalid_utf8",
    line: 3,
    integrity: "unverified",
  });
  for (const [bad, reason] of [
    [header + ' content="private example', "malformed_record"],
    [header + ' content="private example"junk', "malformed_record"],
    [header + " content=example repo=", "malformed_record"],
    [header + " content=example broken", "malformed_record"],
    [header + " content=example repo=a repo=b", "duplicate_field"],
    [header + ' content="a\\nb" esc=2', "invalid_escape_marker"],
    [header + ' content="a\\nb" esc="1"', "invalid_escape_marker"],
    [header, "missing_content"],
    ["scope=demo type=context content=example", "missing_identity"],
    [first.replace("2026-", "broken-"), "invalid_timestamp"],
    [first.replace("12-01", "02-30"), "invalid_timestamp"],
    [header + " content=private\rdata", "malformed_record"],
  ] as const) {
    expect(inspect(first + "\n" + bad + "\n" + second)).toEqual({
      status: "invalid",
      reason,
      line: 3,
      integrity: "unverified",
    });
  }
});

test("writer-compatible oddities warn without hiding later damage", () => {
  for (const extra of [
    { content: "" },
    { content: "  " },
    { scope: "" },
    { type: " " },
    { content: "a b\0c" },
  ]) {
    const row =
      formatLine({
        ts: "2026-12-01T02:03:04Z",
        type: "learning",
        scope: "demo",
        content: "ordinary",
        ...extra,
      }) + "\n";
    expect(inspect(row)).toEqual({
      status: "warning",
      reason: row.includes("\0") ? "nul_byte" : "blank_field",
      line: 1,
      integrity: "unverified",
    });
    expect(inspect(row + header)).toMatchObject({
      status: "invalid",
      reason: "missing_content",
      line: 2,
    });
    expect(inspect(row, digest(row + first))).toMatchObject({
      status: "invalid",
      reason: "digest_mismatch",
    });
  }
});

test("oversized records stop inspection without a damage verdict", () => {
  expect(inspectBytes(new Uint8Array(64 * 1024 * 1024 + 1))).toEqual({
    status: "unavailable",
    reason: "size_limit",
  });
  expect(inspect(first + "x".repeat(1024 * 1024 + 1))).toMatchObject({
    status: "unavailable",
    reason: "line_limit",
    line: 2,
  });
});

test("CLI distinguishes findings from unavailable inputs and keeps paths and values private", () => {
  const root = mkdtempSync(join(tmpdir(), "osi-inspect-"));
  try {
    const file = join(root, "private-snapshot.logfmt");
    const script = join(import.meta.dir, "../../scripts/inspect-snapshot.ts");
    writeFileSync(file, first);
    for (const [args, code, status] of [
      [[file, digest(first)], 0, "well_formed"],
      [[file, digest(second)], 1, "invalid"],
      [[file + ".missing"], 2, "unavailable"],
    ] as const) {
      const child = Bun.spawnSync([process.execPath, script, ...args]);
      expect(child.exitCode).toBe(code);
      expect(child.stderr.toString()).toBe("");
      const output = child.stdout.toString();
      expect(JSON.parse(output).status).toBe(status);
      expect(output).not.toContain("private");
      expect(output).not.toContain(digest(first));
    }
  } finally {
    removeStore(root);
  }
});

test("empty copies and complete final rows without a newline are warnings", () => {
  for (const empty of ["", " \r\n\n"])
    expect(inspect(empty)).toMatchObject({
      status: "warning",
      reason: "empty",
    });
  expect(inspect(first.trimEnd())).toEqual({
    status: "warning",
    reason: "missing_final_newline",
    line: 1,
    integrity: "unverified",
  });
});

test("only independent evidence can detect a clean cut or changed bytes that still parse", () => {
  const full = first + second;
  const expected = digest(full);
  expect(inspect(full, expected)).toEqual({
    status: "well_formed",
    integrity: "matched",
  });
  for (const copy of [
    first,
    full.replaceAll("example", "changed"),
    full.replaceAll(" repo=private-project", ""),
  ]) {
    expect(inspect(copy)).toEqual({
      status: "well_formed",
      integrity: "unverified",
    });
    expect(inspect(copy, expected)).toEqual({
      status: "invalid",
      reason: "digest_mismatch",
      integrity: "mismatch",
    });
  }
  expect(inspect(full, "bad reference")).toEqual({
    status: "unavailable",
    reason: "invalid_reference",
  });
});

test("inspection never writes the primary, snapshot, lock or evidence files", async () => {
  const root = mkdtempSync(join(tmpdir(), "osi-inspect-"));
  try {
    const primary = join(root, "2026-12-01.logfmt");
    const snapshot = join(root, "123-2026-12-01.logfmt");
    writeFileSync(snapshot, first + header + ' content="broken');
    const original = readFileSync(snapshot);
    expect(await inspectSnapshot(primary)).toEqual({
      status: "unavailable",
      reason: "read_failed",
    });
    expect(await inspectSnapshot(root)).toEqual({
      status: "unavailable",
      reason: "not_regular_file",
    });
    expect(await inspectSnapshot(snapshot)).toMatchObject({
      status: "invalid",
      line: 2,
    });
    expect(readdirSync(root)).toEqual(["123-2026-12-01.logfmt"]);
    writeFileSync(primary, first);
    expect(await inspectSnapshot(primary, digest(first))).toEqual({
      status: "well_formed",
      integrity: "matched",
    });
    expect(readFileSync(primary, "utf8")).toBe(first);
    expect(readFileSync(snapshot)).toEqual(original);
    expect(readdirSync(root)).toHaveLength(2);
  } finally {
    removeStore(root);
  }
});
