// Offline inspection of one private copy. Never call the live store loader,
// take a lock or return row values. Structural checks cannot prove completeness.
import { createHash } from "node:crypto";
import { lstat, open } from "node:fs/promises";
import { parseLine } from "../src/core/logfmt/format.ts";
import { ISO_TS_RE } from "../src/store/model/memory.ts";

const maxBytes = 64 * 1024 * 1024;
const maxLineBytes = 1024 * 1024;

// parseLine recovers fields even from partial lines. Require complete tokens
// first, then let the existing decoder handle legacy paths and esc markers.
function rowProblem(line: string) {
  const token = /([A-Za-z0-9_.-]+)=(?:"(?:[^"\\]|\\.)*"|[^\s"]+)(?:\s+|$)/y;
  const keys = new Set<string>();
  while (token.lastIndex < line.length) {
    const match = token.exec(line);
    if (!match) return "malformed_record";
    if (keys.has(match[1])) return "duplicate_field";
    if (match[1] === "esc" && match[0].trimEnd() !== "esc=1")
      return "invalid_escape_marker";
    keys.add(match[1]);
  }
  const row = parseLine(line);
  if (!row?.ts || typeof row.type !== "string" || typeof row.scope !== "string")
    return "missing_identity";
  if (
    typeof row.ts !== "string" ||
    !ISO_TS_RE.test(row.ts) ||
    Number.isNaN(Date.parse(row.ts)) ||
    new Date(row.ts).toISOString().slice(0, 10) !== row.ts.slice(0, 10)
  )
    return "invalid_timestamp";
  if (typeof row.content !== "string") return "missing_content";
  // The store can write these values. Keep scanning for stronger evidence.
  if (line.includes("\0")) return "nul_byte";
  if (!row.type.trim() || !row.scope.trim() || !row.content.trim())
    return "blank_field";
  return undefined;
}

export function inspectBytes(bytes: Uint8Array, expectedSha256?: string) {
  if (expectedSha256 !== undefined && !/^[a-f0-9]{64}$/i.test(expectedSha256))
    return { status: "unavailable", reason: "invalid_reference" } as const;
  if (bytes.length > maxBytes)
    return { status: "unavailable", reason: "size_limit" } as const;
  const integrity =
    expectedSha256 === undefined
      ? "unverified"
      : createHash("sha256").update(bytes).digest("hex") ===
          expectedSha256.toLowerCase()
        ? "matched"
        : "mismatch";
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let rows = 0;
  let warning: { reason: "nul_byte" | "blank_field"; line: number } | undefined;
  let line = 0;
  let start = 0;
  while (start < bytes.length) {
    line++;
    const lf = bytes.indexOf(10, start);
    const end = lf < 0 ? bytes.length : lf;
    if (end - start > maxLineBytes)
      return {
        status: "unavailable",
        reason: "line_limit",
        line,
        integrity,
      } as const;
    let text: string;
    try {
      text = decoder.decode(bytes.subarray(start, end));
    } catch {
      return {
        status: "invalid",
        reason: "invalid_utf8",
        line,
        integrity,
      } as const;
    }
    start = end + 1;
    if (lf >= 0 && text.endsWith("\r")) text = text.slice(0, -1);
    if (text.includes("\r"))
      return {
        status: "invalid",
        reason: "malformed_record",
        line,
        integrity,
      } as const;
    text = text.trim();
    if (!text) continue;
    const reason = rowProblem(text);
    if (reason === "nul_byte" || reason === "blank_field")
      warning ??= { reason, line };
    else if (reason)
      return { status: "invalid", reason, line, integrity } as const;
    rows++;
  }
  if (integrity === "mismatch")
    return { status: "invalid", reason: "digest_mismatch", integrity } as const;
  if (warning) return { status: "warning", ...warning, integrity } as const;
  if (!rows) return { status: "warning", reason: "empty", integrity } as const;
  if (bytes.at(-1) !== 10)
    return {
      status: "warning",
      reason: "missing_final_newline",
      line,
      integrity,
    } as const;
  return { status: "well_formed", integrity } as const;
}

export async function inspectSnapshot(file: string, expectedSha256?: string) {
  try {
    if (!(await lstat(file)).isFile())
      return { status: "unavailable", reason: "not_regular_file" } as const;
    const handle = await open(file, "r");
    try {
      const before = await handle.stat();
      if (!before.isFile())
        return { status: "unavailable", reason: "not_regular_file" } as const;
      if (before.size > maxBytes)
        return { status: "unavailable", reason: "size_limit" } as const;
      const bytes = Buffer.alloc(before.size);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(
          bytes,
          offset,
          bytes.length - offset,
          offset,
        );
        if (!bytesRead) break;
        offset += bytesRead;
      }
      const after = await handle.stat();
      if (
        offset !== before.size ||
        after.size !== before.size ||
        after.mtimeMs !== before.mtimeMs
      )
        return {
          status: "unavailable",
          reason: "changed_during_read",
        } as const;
      return inspectBytes(bytes, expectedSha256);
    } finally {
      await handle.close();
    }
  } catch {
    return { status: "unavailable", reason: "read_failed" } as const;
  }
}

if (import.meta.main) {
  const [file, digest, extra] = process.argv.slice(2);
  if (!file || extra !== undefined) {
    console.error(
      "Usage: bun scripts/inspect-snapshot.ts FILE [EXPECTED_SHA256]",
    );
    process.exitCode = 2;
  } else {
    const report = await inspectSnapshot(file, digest);
    console.log(JSON.stringify(report));
    process.exitCode =
      report.status === "well_formed"
        ? 0
        : report.status === "unavailable"
          ? 2
          : 1;
  }
}
