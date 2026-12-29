// Deterministic reflection triggers T1/T2/T4. Evidence capture is driven by
// tool results, never by a model decision. Nothing here injects into chat.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { listGlob } from "../core/runtime/glob.ts";
import { recordBestEffort } from "../telemetry/record.ts";
import { evidenceDir } from "../core/config/paths.ts";
import { parseLine } from "../core/logfmt/format.ts";
import { readLines } from "../core/logfmt/read.ts";
import { redactSecrets, containsSecret } from "../store/secrets.ts";
import { flattenMemoryText } from "../store/sanitize.ts";
import { recordOutcome } from "../telemetry/ledger.ts";
import {
  session,
  setLastSeenSid,
  lastSeenSid,
  type SessionState,
  type ToolResult,
  type Finding,
} from "../core/state.ts";
import { MAX_FILES, MAX_FILE_CHARS } from "../store/model/memory.ts";

export interface AfterInput {
  tool?: unknown;
  sessionID?: unknown;
  callID?: unknown;
  args?: unknown;
}

export interface AfterOutput {
  output?: unknown;
  metadata?: Record<string, unknown>;
}

// Code-touching tools. Seeing one of these in the session is evidence the model
// actually engaged with the code it later writes about (GATE-4's behavior-
// grounded injection): reading/grepping a shot of live code, editing it, or
// running commands. Empirical behavior substitutes for hand-copied refs.
const ENGAGEMENT_TOOLS = new Set([
  "grep",
  "glob",
  "read",
  "edit",
  "write",
  "bash",
  "shell",
]);

const RECENT_EVIDENCE_CALLS = 10;
// the retained call tail. A resident server must not grow one session's
// ledger without bound; past the cap the OLDEST entries drop. Everything the
// pipeline needs past the cap is recorded on SessionState as it happens
// (callsTotal, reDerives, firstCallTs, sawEngagement, sawGateCheck), so
// telemetry counts, grounding signals and ms_to_tap keep their full-session
// meaning; attribution (callsFor) sees the retained tail.
// The cap sits ABOVE the 2,000-call scale pinned by write-evidence.test.ts
// (the full ledger stays available at that scale), so that contract
// keeps holding; the bound is the point — a pathological resident session
// grows this to hundreds of thousands of entries, and 4,096 is where the
// tail is cut.
export const CALLS_CAP = 4096;

// ---- Attested findings ------------------------------------------------------
// Empirical runtime-behavior facts — what a probe printed, what exception a
// command surfaced — never reached the capture prompt: it rendered
// conversation text only, and the only ledger-measured channel covered gate
// failures. Measured on run29: 32 shell calls, every probe output absent from
// every capture prompt (the prompt even said "No command failed in this
// session"). These constants record the exception observations AT RECORD TIME,
// on the full redacted text.
export const FINDINGS_PER_CALL = 3;
// Session recording budget, first-N-wins: a pathological resident session
// cannot grow the findings ledger without bound (the CALLS_CAP philosophy —
// the bound is the point).
export const FINDINGS_SESSION_BUDGET = 24;
// The message run is capped at record time so a rendered entry stays bounded;
// the regex below is built from this constant, so the two cannot drift.
export const FINDING_MSG_CHARS = 160;
// The predicate the design was measured with (repro P3, run29 material): a
// capitalized identifier ending in Error/Exception, followed by a colon-or-
// space and a message run. `[:\s]+` may cross a newline — the stated residual
// is that source-quoted output can then carry a non-empty message; the
// message floor kills the measured empty-message class, the block frames
// observations for model judgment, and the availability layer refuses pure
// restatements at the write boundary.
const FINDING_RE = new RegExp(
  String.raw`\b([A-Z][A-Za-z0-9_]*(?:Error|Exception))\b[:\s]+([^\n]{0,${FINDING_MSG_CHARS}})`,
  "g",
);
// Dedupe key: type plus the first chars of the message, so dict/bytes/
// object/complex TypeErrors from one probe output all survive (a type-only
// dedupe collapses them — measured) while the same observation from a second
// probe does not ride twice.
const FINDING_DEDUPE_PREFIX = 40;

/**
 * Exception observations in one tool output, bounded at FINDINGS_PER_CALL.
 * TOTAL like the rest of capture: empty or non-string text yields []. A
 * finding needs a message with at least one alphanumeric character — the
 * measured false-positive class is shell output quoting source
 * (`except TypeError:`), whose message run is empty.
 */
export function extractFindings(text: string): Finding[] {
  if (!text) return [];
  const out: Finding[] = [];
  const seen = new Set<string>();
  for (const m of text.matchAll(FINDING_RE)) {
    if (out.length >= FINDINGS_PER_CALL) break;
    const type = m[1];
    const msg = (m[2] ?? "").trim();
    if (!type || !/[A-Za-z0-9]/.test(msg)) continue;
    const key = findingKey({ type, msg });
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ type, msg });
  }
  return out;
}

/**
 * The dedupe key of a finding: type plus message prefix. Exported so the
 * window assembly (src/capture/policy.ts) dedupes with the SAME key the
 * extractor used at record time — two key definitions would drift.
 */
export function findingKey(f: Finding): string {
  return `${f.type}|${f.msg.slice(0, FINDING_DEDUPE_PREFIX)}`;
}

// Pending recovery stores IDs only; the full attribution ledger stays in calls.
function trackPending(s: SessionState, rec: ToolResult): void {
  const pending = s.pendingGate;
  if (!pending) return;
  pending.count++;
  if (rec.tool === "edit" || rec.tool === "write") {
    pending.fix = { call: rec.call, index: pending.count };
  }
  pending.chain.push(rec.call);
  if (pending.chain.length > RECENT_EVIDENCE_CALLS) pending.chain.shift();
}
// Recent engagement + latest gate check + FAIL/fix/PASS + tool FAIL/PASS.
export const MAX_WRITE_EVIDENCE_REFS = RECENT_EVIDENCE_CALLS + 1 + 3 + 2;

function trackCall(s: SessionState, rec: ToolResult): void {
  s.calls.push(rec);
  s.callsTotal++;
  if (["grep", "glob", "read"].includes(rec.tool)) s.reDerives++;
  if (!s.firstCallTs) s.firstCallTs = rec.ts;
  if (ENGAGEMENT_TOOLS.has(rec.tool)) s.sawEngagement = true;
  if (rec.gateCheck) s.sawGateCheck = true;
  if (s.calls.length > CALLS_CAP) s.calls.splice(0, s.calls.length - CALLS_CAP);
  s.writeEvidence ??= { recent: [] };
  const evidence = s.writeEvidence;
  if (ENGAGEMENT_TOOLS.has(rec.tool)) {
    evidence.recent.push(rec.call);
    if (evidence.recent.length > RECENT_EVIDENCE_CALLS) evidence.recent.shift();
  }
  if (rec.gateCheck) evidence.gateCheck = rec.call;
}

// True once the session has exercised the codebase (the FAIL->PASS signals use
// the same whitelist, so engagement == "a tool_result was recorded for a code
// tool"). Sticky: the CALLS_CAP tail dropping the original engagement
// call must not un-ground a session that demonstrably engaged.
export function hasEngagement(sid: string): boolean {
  return session(sid).sawEngagement;
}

// File-keyed surfacing (POC): the files this session actually touched, derived
// AT CAPTURE TIME from the session's own tool history.
// Writes before reads (the row is about what it changed), newest first within
// each bucket, deduped across BOTH buckets before the cap slice (a file read
// AND written is one key, not two of MAX_FILES), capped at MAX_FILES.
// grep/glob args are search patterns, not file paths, so only path-carrying
// tools contribute. A path the store's write choke point would refuse —
// credential-shaped or carrying control characters — is OMITTED here, not
// carried to a throw: the row still lands, minus the unsafe key.
const FILE_PATH_TOOLS = new Set(["edit", "write", "read"]);
const WRITE_TOOLS = new Set(["edit", "write"]);
function pathLike(arg: string): boolean {
  // Each tool argument is one path. The store would split it at a comma.
  if (arg.length > MAX_FILE_CHARS || arg.includes(" ") || arg.includes(","))
    return false;
  if (containsSecret(arg) || flattenMemoryText(arg) !== arg) return false;
  return /[\\/]/.test(arg) || /\.[A-Za-z][A-Za-z0-9]{0,4}$/.test(arg);
}
export function touchedFiles(sid: string): string[] {
  const s = session(sid);
  const writes: string[] = [];
  const reads: string[] = [];
  for (let i = s.calls.length - 1; i >= 0; i--) {
    const rec = s.calls[i]!;
    if (!FILE_PATH_TOOLS.has(rec.tool)) continue;
    const arg = rec.arg;
    if (!arg || !pathLike(arg)) continue;
    const bucket = WRITE_TOOLS.has(rec.tool) ? writes : reads;
    if (!bucket.includes(arg)) bucket.push(arg);
  }
  const all = [...writes];
  for (const r of reads) if (!all.includes(r)) all.push(r);
  return all.slice(0, MAX_FILES);
}

// Only the invoked runner can attest a gate. A filename, search pattern or
// argument naming a different runner says nothing about the command's result.
const PACKAGE_RUNNER = /^(?:bunx?|npm|npx|pnpm|yarn|deno)$/;

export function gateCmd(cmd: string): string | null {
  // Keep quoted patterns and escaped separators inside their arguments.
  // Consider only the final command: a shell result has just one exit code.
  const line = cmd
    .replace(/"(?:[^"\\]|\\.)*"|'[^']*'|\\./gs, (s) =>
      s.startsWith("\\")
        ? "_"
        : s.slice(1, -1).replace(/[\s;&|#]/g, "_") || "_",
    )
    .replace(/(^|\s)#.*/g, "$1")
    .trimEnd();
  // A successful left side can skip the entire fallback.
  if (line.includes("||") || line.includes("<<") || line.endsWith("&"))
    return null;
  const segment = line
    .split(/[;|\n]+|(?<![<>])&+/)
    .findLast((part) => part.trim());
  if (!segment) return null;
  const words = segment
    .trim()
    .replace(/^\(\s*|\)$/g, "")
    .split(/\s+/);
  let i = words[0] === "env" ? 1 : 0;
  while (/^[A-Za-z_]\w*=/.test(words[i] ?? "")) i++;
  const head = words[i++]?.split("/").pop();
  if (!head) return null;
  if (/^(?:go|make)$/.test(head)) return words[i] === "test" ? "test" : null;
  if (/^python[23]?$/.test(head) && words[i] === "-m")
    return words[i + 1] === "pytest" ? "test" : null;

  let runner = head;
  if (PACKAGE_RUNNER.test(head)) {
    if (words[i] === "--filter" || words[i] === "--workspace") i += 2;
    if (/^(?:run|exec|dlx|x)$/.test(words[i] ?? "")) i++;
    if (words[i] === "--" || words[i] === "--yes" || words[i] === "-y") i++;
    runner = (words[i++] ?? "").split("@", 1)[0];
    if (/^test(?:$|[:-])/.test(runner)) return "test";
  }
  if (runner === "pytest" || runner === "py.test") return "test";
  if (runner === "vitest" || runner === "playwright") return runner;
  if (runner === "biome" && words[i] === "lint") return "lint";
  if (/^(?:lint|eslint|stylelint|pylint)(?:$|:)/.test(runner)) return "lint";
  if (runner === "tsc" || runner === "build:source") return "tsc";
  return null;
}

function argString(args: unknown): string {
  if (!args || typeof args !== "object") return "";
  const a = args as Record<string, unknown>;
  const v = a.command ?? a.cmd ?? a.pattern ?? a.query ?? a.path ?? a.filePath;
  return typeof v === "string" ? v : "";
}

function exitCode(out: AfterOutput): number | undefined {
  const m = out.metadata;
  if (!m) return undefined;
  const v = m.exitCode ?? m.exit ?? m.code;
  return typeof v === "number" ? v : undefined;
}

function classify(tool: string, out: AfterOutput): "FAIL" | "PASS" {
  const text = typeof out.output === "string" ? out.output : "";
  if (tool === "bash" || tool === "shell") {
    const code = exitCode(out);
    if (typeof code === "number") return code === 0 ? "PASS" : "FAIL";
    if (/\b(failed|failure|error|not found|command failed)\b/i.test(text))
      return "FAIL";
    return "PASS";
  }
  if (tool === "grep" || tool === "glob") {
    if (/no (matches|files|results)|no output found|did not match/i.test(text))
      return "FAIL";
    if (/\d+\s+match/i.test(text)) return "PASS";
    return text.trim() ? "PASS" : "FAIL";
  }
  return "PASS";
}

function summarize(text: string, n = 80): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > n ? one.slice(0, n) + "…" : one;
}

export async function afterTool(
  input: AfterInput,
  out: AfterOutput,
): Promise<void> {
  const tool = typeof input.tool === "string" ? input.tool : "?";
  const sid = typeof input.sessionID === "string" ? input.sessionID : undefined;
  const call = typeof input.callID === "string" ? input.callID : "?";
  const cmd = argString(input.args);
  const text = typeof out.output === "string" ? out.output : "";
  // Scrub before extracting findings or truncating the in-memory summary.
  const safeText = text ? redactSecrets(text) : "";
  const status = classify(tool, out);
  const ts = new Date().toISOString();

  const s = session(sid ?? "?");
  const turnKey = s.turnKey;
  // Attested findings: exception observations from the FULL redacted
  // output, at record time — the stored summary truncates traceback-shaped
  // exceptions ("ImportEr…", measured), so the summary is not a source. Any
  // tool's output is mined, not a bash/shell whitelist: run29's ledger already
  // carried an "execute" probe tool, and a whitelist lets a host rename
  // silently escape extraction with no test failing. First-N-wins budget.
  const room = FINDINGS_SESSION_BUDGET - s.findingsTotal;
  const found = room > 0 ? extractFindings(safeText).slice(0, room) : [];
  const rec: ToolResult = {
    call,
    tool,
    summary: summarize(safeText),
    ts,
    status: null,
    arg: cmd || undefined,
    turn: s.turns,
    ...(found.length ? { findings: found } : {}),
  };
  if (found.length) s.findingsTotal += found.length;
  const family = tool === "bash" || tool === "shell" ? gateCmd(cmd) : null;

  if (
    ["grep", "glob", "read", "edit", "write", "bash", "shell"].includes(tool)
  ) {
    await recordBestEffort(
      "tool_result",
      {
        tool,
        title: tool,
        status,
      },
      true,
      sid,
    );
    rec.status = status;
  }

  // ---- Completion gate FAIL -> PASS ----------------------------------------
  if (family) {
    rec.gateCheck = true;
    rec.cmd = family;
    await recordBestEffort("gate_check", { cmd: family, status }, true, sid);
    // the same fact in the use ledger, where a ride recorded on this
    // turn can be joined to it. Evidence is the audit trail — pruned and
    // quarantined on its own schedule — so the join cannot live there.
    if (sid && turnKey && rec.turn !== undefined)
      await recordOutcome(
        sid,
        rec.turn,
        status,
        family,
        Date.parse(ts),
        turnKey,
      );
    if (status === "FAIL") {
      s.pendingGate = { call, cmd: family, chain: [], count: 0 };
    } else if (s.pendingGate && s.pendingGate.cmd === family) {
      const pend = s.pendingGate;
      const fix = pend.fix?.call ?? call;
      const oldFix =
        pend.fix && pend.fix.index <= pend.count - pend.chain.length;
      const chainCalls = [
        pend.call,
        ...(oldFix ? [fix] : []),
        ...pend.chain,
        call,
      ];
      await recordBestEffort(
        "t4_learning",
        {
          type: "learning",
          gate: `bash:${family}`,
          from: "FAIL",
          to: "PASS",
          gate_couple: true,
          evidence_chain: `[${chainCalls.join(",")}]`,
          evidence_chain_count: pend.count + 2,
          fix_ref: fix,
        },
        false,
        sid,
      );
      s.writeEvidence ??= { recent: [] };
      s.writeEvidence.gateRecovery = [pend.call, fix, call];
      s.pendingGate = null;
    } else if (s.pendingGate) {
      trackPending(s, rec);
    }
    trackCall(s, rec);
    return;
  }

  // Keep the pending gate chain (grep/read/edit between FAIL and PASS).
  trackPending(s, rec);
  trackCall(s, rec);

  // ---- Failed -> fixed retry (non-gate tools) -------------------------------
  if (["grep", "glob", "read"].includes(tool)) {
    const prev = s.lastByTool.get(tool);
    if (prev && prev.status === "FAIL" && status === "PASS" && !prev.emitted) {
      prev.emitted = true;
      await recordBestEffort(
        "t1_evidence",
        {
          from: "FAIL",
          to: "PASS",
          evidence_refs: `[${prev.call},${call}]`,
          kind: "learning",
        },
        false,
        sid,
      );
      s.writeEvidence ??= { recent: [] };
      s.writeEvidence.toolRecovery = [prev.call, call];
    }
    s.lastByTool.set(tool, { status, call, emitted: prev?.emitted ?? false });
  }
}

export async function onCompacting(input: AfterInput): Promise<void> {
  const sid = typeof input.sessionID === "string" ? input.sessionID : "?";
  const s = session(sid);
  await recordBestEffort(
    "t2_compaction",
    {
      session: sid,
      captured_calls: s.callsTotal,
      pending_gate: s.pendingGate ? s.pendingGate.call : "-",
    },
    false,
  );
  await finalizeSession(sid);
}

// IDs for callers that explicitly need the ledger: the retained tail (capped
// at CALLS_CAP, oldest dropped first —). Production write contexts use
// writeEvidence so they do not allocate this growing list.
export function evidenceCalls(sid: string): string[] {
  return session(sid).calls.map((c) => c.call);
}

// A detached, bounded snapshot for GateContext. Do not map the entire ledger
// on each write: it grows throughout the session. Pin the actual trigger
// witnesses when recorded rather than trying to reconstruct a FAIL->PASS
// pairing from a cropped tail. The full ledger remains available above.
export function writeEvidence(sid: string): {
  evidenceCalls: string[];
  evidenceCallsCount: number;
} {
  const s = session(sid);
  const evidence = s.writeEvidence;
  const refs = new Set([
    ...(evidence?.gateRecovery ?? []),
    ...(evidence?.toolRecovery ?? []),
    ...(evidence?.gateCheck !== undefined ? [evidence.gateCheck] : []),
    ...(evidence?.recent ?? []),
  ]);
  return { evidenceCalls: [...refs], evidenceCallsCount: s.callsTotal };
}

// Memory attribution (src/inject/attribution.ts) reads the per-session
// tool ledger. Drop the oldest calls first to bound it at CALLS_CAP.
export function callsFor(sid: string): ToolResult[] {
  return session(sid).calls;
}

export function hasGateCheck(sid: string): boolean {
  return session(sid).sawGateCheck;
}

// ---- Session-convergence tracking (time-to-frontier) -----------------------
// The measurable win: sessions should reach the previous frontier quickly and
// stop re-deriving/ re-litigating. Everything here is deterministic — turn
// counts from completed messages, "frontier tap" from the FIRST memory_recall
// that surfaced an open thread, re-derivation from grep/glob/read results. The
// per-session rollup lands in EVIDENCE (data, never chat — I3), and only a
// tiny aggregate fact may ride the frontier block in the digest.

export function markTurn(sid: string): void {
  const s = session(sid);
  s.turns++;
  s.turnKey = crypto.randomUUID();
  if (!s.firstActivityTs) s.firstActivityTs = new Date().toISOString();
}

export function markFrontierTap(sid: string, call: string): void {
  const s = session(sid);
  if (s.firstTap) return;
  s.firstTap = { call, turn: s.turns, ts: new Date().toISOString() };
}

export function firstFrontierTap(
  sid: string,
): { call: string; turn: number; ts: string } | undefined {
  return session(sid).firstTap;
}

// Idempotent per-session rollup. Emitted only when the session had any
// activity (a message or a tool result), so noise-free sessions stay silent.
export async function finalizeSession(sid: string): Promise<void> {
  const s = session(sid);
  if (s.finalized) return;
  s.finalized = true;
  if (s.callsTotal === 0 && s.turns === 0) return;
  const tap = s.firstTap;
  const start = s.firstActivityTs ?? s.firstCallTs;
  const ms =
    tap && start
      ? Math.max(0, Date.parse(tap.ts) - Date.parse(start))
      : undefined;
  await recordBestEffort(
    "session_convergence",
    {
      session: sid,
      turns: s.turns,
      tap_at: tap ? tap.call : "-",
      turns_to_tap: tap ? tap.turn : undefined,
      re_derives: s.reDerives,
      ms_to_tap: ms,
      calls: s.callsTotal,
    },
    false,
  );
}

// Called from the session prompt hook: opening a new session closes the previous one
// (the host has no session-end hook, so a push handoff — new session in the
// same process — is the closest deterministic close).
export async function checkNewSession(sid: string): Promise<void> {
  if (sid === lastSeenSid()) return;
  const prev = lastSeenSid();
  if (prev) await finalizeSession(prev);
  setLastSeenSid(sid);
}

// Tiny aggregate for the frontier digest block: how many recent sessions
// reached the frontier, and how fast on average. Data-only; never the evidence
// logfmt itself. Empty string when there is no measurement yet (fresh install).
// Merges two evidence streams: the per-session rollup (has turns_to_tap) and
// the frontier_tapped rows (a tap that landed AFTER the session was finalized
// at compaction — the late-tap race — so the rollup's tap_at was already "-").
export async function recentConvergenceSummary(limit = 6): Promise<string> {
  const dir = evidenceDir();
  if (!existsSync(dir)) return "";
  const files: string[] = [];
  for (const f of await listGlob(dir, "*.logfmt")) files.push(join(dir, f));
  files.sort();
  // sid -> tap turn from frontier_tapped rows (late taps lost from rollups).
  const lateTaps = new Map<string, number>();
  const rows: { session: string; turn: number | null }[] = [];
  for (const file of files) {
    for (const line of await readLines(file)) {
      const p = parseLine(line);
      if (!p) continue;
      if (p.ev === "frontier_tapped" && typeof p.sid === "string") {
        const t = Number(p.turn);
        if (Number.isFinite(t) && !lateTaps.has(p.sid)) lateTaps.set(p.sid, t);
      } else if (p.ev === "session_convergence") {
        const tap =
          typeof p.turns_to_tap === "string" && p.turns_to_tap !== ""
            ? Number(p.turns_to_tap)
            : NaN;
        rows.push({
          session: String(p.session ?? ""),
          turn: Number.isFinite(tap) ? tap : null,
        });
      }
    }
  }
  const recent = rows.slice(-limit);
  const tapped = recent.filter(
    (r) => r.turn !== null || lateTaps.has(r.session),
  );
  if (!recent.length || !tapped.length) return "";
  const sum = tapped.reduce(
    (a, r) => a + (r.turn ?? lateTaps.get(r.session) ?? 0),
    0,
  );
  const avg = sum / tapped.length;
  const label = avg % 1 === 0 ? String(avg) : avg.toFixed(1);
  return `${recent.length} sessions tracked, ${tapped.length} reached the frontier (first tap ~${label} turns)`;
}
