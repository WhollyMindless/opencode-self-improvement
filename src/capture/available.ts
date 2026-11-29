// capture spends its budget on facts the next session cannot obtain any
// other way.
//
// Measured (FINDINGS 2026-11-10, base3 vs base4): reuse does not pay — six pairs,
// every arm 6/6, median L2/L0 0.98x — while transport does: an empty store 0/5,
// the same store seeded 5/5. The difference is not "interesting" and not
// "durable". It is whether the next session could get the fact by itself. Capture
// had no notion of that question, and at roughly a third of a session's own
// generation a row that changes nothing is not free.
//
// Two availability questions are answerable by a CODE PATH, with no prompt and no
// model call, which is what criterion 1 demands:
//
//   1. Is this text already in the working tree? A row that restates a tracked
//      file is readable there by the next session.
//   2. Is this command already declared by the project's own gates? A row that
//      says "run `make deploy`" is answered by the Makefile.
//
// Both questions now REFUSE the candidate at capture time: the next session
// reads the file named in the refusal line, so the row buys nothing. An
// earlier refusal rule was retired for matching fragments — it refused rows
// that were not restatements at all — and the matcher built in its place is
// the predicate that refuses now:
//
//   - every claim is checked, not sampled: one unchecked clause is enough to
//     make the row new, and the unchecked part is where the new fact lives;
//   - polarity and numbers are VETOES, not evidence: they can only decline to
//     refuse, never create a refusal. The number check is the house
//     `numericTokens` set from `core/tokenize.ts`; see the two vetoes below
//     for why the polarity check keeps its own cue list as well.
//
// The vetoes can only REMOVE a refusal, never add one — which holds only
// because the one place that compares two texts, `findClause`, compares them
// on the narrow cue list. Widen that comparison and agreement gets easier,
// and an agreement is what refuses; see VETO 1. Saltzer & Schroeder's
// fail-safe principle, applied to a suppression filter: the default is keep,
// and a bug must surface as a visible duplicate rather than as content that
// is gone.
//
// The two error directions are not symmetric, and the shape follows that. A
// wrong keep costs one redundant row — a second copy of something readable
// in the tree. A wrong refusal costs a fact the next session cannot rebuild,
// and the transport benchmark says the store's only measured benefit is
// exactly those facts. So refusal demands the strictest evidence the check
// can hold — every assertion restatable verbatim modulo formatting, same
// polarity, no new figure — and abstains, keeping the candidate, on anything
// less. Refusal is scoped to auto-capture: direct writes, updates, imports
// and consolidation are not this filter's business. History: docs/adr/.
//
// Fail-open is the rule throughout. A missing git, an unreadable file, a repo
// that is not a repo, or a budget that ran out is NOT evidence that a fact is
// available — refusing on those would lose the transport win, which is the one
// measured benefit capture has. Every uncertainty keeps the candidate.
import { lstatSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { runCommandSync, type SyncResult } from "../core/runtime/proc.ts";
import {
  figureExtent,
  literalCommandArgs,
  numericTokens,
  POL_NEG,
  polaritySigns,
  tokens,
} from "../core/tokenize.ts";
import { redactSecrets } from "../store/secrets.ts";

/** What made a candidate restatable, and where the next session can get it. */
export type AvailabilityVerdict = {
  reason: "in_tracked_file" | "declared_gate";
  /** Repo-relative file, or the gate's location (`package.json scripts.test`). */
  where: string;
  /** The span that matched, for the evidence line. */
  matched: string;
};

// Tokens that carry no claim of their own: function words, and the handful of
// verbs whose whole meaning is "this command gets run". A fragment made of
// nothing but these is a MENTION, and a mention is what the manifest already
// declares. Everything else is a claim, however short it is — `never` is five
// characters and it is the entire fact: a length
// cutoff drops `Never` and refuses the prohibition).
//
// This is a whitelist for FILLER, which is the only direction a word list can
// safely go: a word left off it is read as a claim and the row is kept. The
// RESTRICTION list this replaces whitelisted what counted as NEW, so every word
// missing from it lost a fact.
//
// Temporal and conditional words (before, after, until, unless, when, if, only,
// once) and every modal are deliberately absent: they state a condition, and a
// manifest declares THAT a command exists, never when it may be run.
//
// Exported for the coverage sweep pin in `test/capture/`: the pin must decide
// "dropped only FILLER" with the SAME whitelist the matcher uses, or a drift
// between two copies loosens the pin in silence.
export const FILLER = new Set([
  // function words
  "a",
  "an",
  "the",
  "this",
  "that",
  "these",
  "those",
  "and",
  "or",
  "but",
  "so",
  "of",
  "to",
  "in",
  "on",
  "at",
  "by",
  "for",
  "with",
  "from",
  "as",
  "than",
  "it",
  "its",
  "us",
  "we",
  "our",
  "you",
  "your",
  "they",
  "their",
  "them",
  "he",
  "she",
  "i",
  "me",
  "my",
  "is",
  "are",
  "am",
  "was",
  "were",
  "be",
  "been",
  "being",
  "do",
  "does",
  "did",
  "have",
  "has",
  "had",
  // mention verbs: "ship with X", "run X", "use X" say only that X is there
  "run",
  "runs",
  "running",
  "use",
  "uses",
  "using",
  "ship",
  "ships",
  "shipping",
  "deploy",
  "deploys",
  "deploying",
  "call",
  "calls",
  "calling",
  "invoke",
  "invokes",
  "invoking",
  "execute",
  "executes",
  "executing",
]);

// Assertion boundaries: the edges of the one sentence a match is judged inside.
// The candidate is split on these, and the text in the tree is walked back to
// them. Code 0 is the joiner the scan puts between tracked
// files, so a clause can never match across two of them.
function isBoundary(code: number): boolean {
  return (
    code === 46 || // .
    code === 59 || // ;
    code === 58 || // :
    code === 44 || // ,
    code === 10 || // newline
    code === 0 // the file joiner
  );
}

// Words that reverse an assertion. This is deliberately NOT the RESTRICTION
// list it replaces. That list tried to decide whether a candidate says anything
// NEW, and an open vocabulary can never do that:
// any word left off the list reopens the class. This one answers one closed
// question — does the sentence the tree states have the same POLARITY as the
// clause matched inside it? `We do not use tabs` and `Use tabs` are not the
// same assertion, and a gate that cannot tell them apart stores the reversal of
// the rule it was reading.
const NEGATION =
  /\b(no|not|nor|never|none|cannot|can'?t|don'?t|doesn'?t|didn'?t|won'?t|isn'?t|aren'?t|without|lacks?|lacking|absent|avoid\w*|prohibit\w*|forbid\w*|disallow\w*|refrain\w*|refuses?|instead of|rather than)\b/;

/**
 * VETO 1: is this sentence reversed?
 *
 * Two sources, unioned, because they answer different questions:
 *
 *   - `NEGATION`, the cue list: "we do NOT use tabs" is negated prose.
 *   - `core/tokenize.ts`'s `polaritySigns`, which is NOT a negation detector and
 *     must not be used as one. It extracts the SIGNED PREDICATES a text asserts
 *     for the contradiction surface, so "we do not use tabs" returns `[]` —
 *     `use` is not a table term. Substituting it for the cue list would have
 *     compared `[]` with `[]`, matched, and re-opened the exact round-3 defect
 *     this regex was written to close. What it adds here is the part a cue list
 *     cannot see: the antonym pairs and the dual-role "never", so "must never
 *     disable" and "enable" do not read as the same claim.
 *
 * USE THIS ONLY WHERE THE ANSWER IS ABSOLUTE. `forbidsCommand` asks "does this
 * sentence forbid the command?" and a yes declines to refuse, so widening it can
 * only ever decline — the fail-safe direction.
 *
 * The relative use, where one text's polarity is compared with another's, is
 * `cueNegated`, and the difference is not academic. Equality gets EASIER as both
 * predicates get broader, and in `findClause` an agreement is what CREATES the
 * refusal. The union predicate must never be that comparison: on the tree
 * `Do not assume the cleaner removes unused rows.` against the candidate
 * `The cleaner removes unused rows.`, `polaritySigns` reads the dual-role
 * `removes` as negative in BOTH strings, the union agrees, and the affirmative
 * claim is refused as restating the sentence that warns against it. The cue
 * list alone sees `not` on one side and nothing on the other and declines;
 * `test/capture/availability-case-bank.test.ts` pins that shape. That is the
 * defect this veto exists for, arriving from the opposite direction.
 */
function negated(text: string): boolean {
  return NEGATION.test(text) || polaritySigns(text).includes(POL_NEG);
}

/**
 * Cue-list polarity, for the one place that COMPARES two texts. Narrow on
 * purpose: a broader predicate here agrees more often, and every extra agreement
 * is a refusal.
 */
function cueNegated(text: string): boolean {
  return NEGATION.test(text);
}

/**
 * True when every figure `text` states appears in `known` as a whole token —
 * the figure rule behind both figure checks, aimed at the matched region on the
 * tracked path and at the vouching declarations on the gate path.
 * `core/tokenize.ts` states the grammar and `store/tombstones/tombstone.ts`
 * measures why a figure is checked at all: a correction scores HIGHER than an
 * honest rewording, so overlap alone cannot separate "the same fact again" from
 * "the fact has changed". `claims()` no longer splits
 * inside a figure and `findClause` admits no hit that cuts one, so a figure the
 * tree never states (`1.5`, `1.4.3`, `10.20.30.40`) cannot reassemble from
 * fragments of separate sentences; this check stays as the second net, because
 * it costs nothing on the fail-open side and catches a figure in prose that no
 * claim matched. A corrected figure is the transport class, the row the store
 * exists to keep. Fails safe in both directions of uncertainty: a candidate
 * with no figures has an empty set and stays restatable.
 */
function figuresWithin(text: string, known: Set<string>): boolean {
  for (const n of numericTokens(text)) if (!known.has(n)) return false;
  return true;
}
// The scan is bounded by bytes, not files: a monorepo's tracked list is huge and
// the point is a cheap check, not an index. One capture pass already pays for a
// model call, which costs far more than this.
export const DEFAULT_SCAN_BUDGET = 2 * 1024 * 1024;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_LIST_FILES = 20_000;
const LIST_TIMEOUT_MS = 2_000;

// Docs and config carry restated facts far more often than source does, so they
// are read first and are the first to consume the byte budget.
const PRIORITY = [
  ".md",
  ".mdx",
  ".txt",
  ".adoc",
  ".json",
  ".jsonc",
  ".yaml",
  ".yml",
  ".toml",
];
const TEXT_EXTENSIONS = new Set([
  ...PRIORITY,
  ".ts",
  ".tsx",
  ".js",
  ".mjs",
  ".cjs",
  ".jsx",
  ".go",
  ".py",
  ".rs",
  ".rb",
  ".java",
  ".kt",
  ".c",
  ".h",
  ".cc",
  ".sh",
  ".bash",
  ".sql",
  ".css",
  ".html",
]);
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", "vendor"]);

/**
 * Normalise for a "same words, different wrapping" comparison: case, markdown
 * emphasis and backticks, and runs of whitespace. A whitespace run containing
 * newlines becomes ONE `\n` — a hard break — only where a line break really
 * ends an assertion: a blank line, a line that ends in `.` `;` `:`, or a next
 * line that opens a markdown block (`#`, `-`, `>`, `|`). A bare soft newline
 * inside a paragraph becomes a space, because README prose is hard-wrapped
 * mid-sentence and a wrap is formatting: it must not blind the cue list to a
 * bigram like `instead of` split across lines, and it must not end the
 * assertion the coverage test walks. This is verbatim modulo formatting, and
 * the evidence line says so rather than claiming fuzzy matching.
 */
function norm(s: string): string {
  const lower = s.toLowerCase().replace(/[*_`]/g, "");
  return lower
    .replace(/\s+/g, (run, offset) => {
      if (!run.includes("\n")) return " ";
      if ((run.match(/\n/g) ?? []).length > 1) return "\n";
      const prev = lower.charCodeAt(offset - 1);
      if (prev === 46 || prev === 59 || prev === 58) return "\n";
      const next = lower[offset + run.length];
      if (next === "#" || next === "-" || next === ">" || next === "|")
        return "\n";
      return " ";
    })
    .trim();
}

/**
 * Candidate-side normalisation: a row's own line wrapping is formatting, so
 * every newline — soft or hard — collapses to a space and its claims stay
 * whole. A row that would have to match ACROSS a tree hard break therefore
 * does not match, which keeps the row: the safe direction.
 */
function normCandidate(s: string): string {
  return norm(s).replace(/\n/g, " ");
}

function extOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot >= 0 ? name.slice(dot).toLowerCase() : "";
}

function listed(repoDir: string): string[] | null {
  let p: SyncResult;
  try {
    p = runCommandSync(["git", "ls-files", "-z"], {
      cwd: repoDir,
      timeout: LIST_TIMEOUT_MS,
    });
  } catch {
    return null;
  }
  if (p.exitCode !== 0) return null;
  const out = p.stdout?.toString() ?? "";
  if (!out.trim()) return [];
  return out.split("\0").filter(Boolean).slice(0, MAX_LIST_FILES);
}

interface Slice {
  file: string;
  start: number;
  end: number;
}

/** Declared gates: a command the project already runs, and where it is declared. */
interface Gate {
  label: string;
  args: string[] | null;
  kind: "command" | "script" | "target";
  /** Citation only: the source location and declaration a refusal names. */
  where: string;
  /**
   * Declaration identity. Gates that state the SAME declaration share a group,
   * and only a group member vouches for another: a script's name and its
   * command share one, so `--prod` written in the command vouches for `--prod`
   * in the row. Recipe and workflow step groups key on file, declaration kind,
   * and normalized command text. The cited line is for evidence only.
   */
  group: string;
}

function readTracked(repoDir: string, file: string): string | null {
  const p = join(repoDir, file);
  try {
    const st = lstatSync(p);
    if (!st.isFile() || st.size > MAX_FILE_BYTES) return null;
    return readFileSync(p, "utf8");
  } catch {
    return null;
  }
}

function skipPath(file: string): boolean {
  return file.split("/").some((seg) => SKIP_DIRS.has(seg));
}

function parseGates(repoDir: string, files: string[]): Gate[] {
  const gates: Gate[] = [];
  const add = (
    label: string,
    where: string,
    group: string,
    kind: Gate["kind"] = "command",
    literal = true,
  ) => {
    const n = norm(label);
    if (n.length >= 2 && n.length <= 80)
      gates.push({
        label: n,
        args: literal ? literalCommandArgs(label) : null,
        kind,
        where,
        group,
      });
  };
  for (const file of files) {
    if (skipPath(file)) continue;
    const base = file.slice(file.lastIndexOf("/") + 1);
    const text =
      base === "package.json" ||
      base === "Makefile" ||
      base === "makefile" ||
      base === "justfile" ||
      /^\.github\/workflows\/.+\.ya?ml$/.test(file)
        ? readTracked(repoDir, file)
        : null;
    if (text === null) continue;
    if (base === "package.json") {
      try {
        const pkg = JSON.parse(text) as { scripts?: Record<string, string> };
        for (const [name, cmd] of Object.entries(pkg.scripts ?? {})) {
          const where = `${file} scripts.${name}`;
          add(name, where, where, "script");
          if (typeof cmd === "string") add(cmd, where, where);
        }
      } catch {
        // An unparseable manifest is not evidence of absence.
      }
      continue;
    }
    const lines = text.split("\n");
    if (base === "Makefile" || base === "makefile" || base === "justfile") {
      for (const [i, line] of lines.entries()) {
        const target = /^([A-Za-z0-9_.%-]+)\s*:(?!=)/.exec(line);
        if (target?.[1]) {
          const where = `${file} target ${target[1]}`;
          add(target[1], where, where, "target");
        }
        const recipe = /^\t+([^\s].*)$/.exec(line);
        if (recipe?.[1])
          add(
            recipe[1],
            `${file}:${i + 1} recipe`,
            `${file} recipe ${norm(recipe[1])}`,
          );
      }
      continue;
    }
    for (const [i, line] of lines.entries()) {
      const run = /^\s*-?\s*run:\s*(["']?)(.+?)(["']?)\s*$/.exec(line);
      if (run?.[2])
        add(
          run[2],
          `${file}:${i + 1} run`,
          `${file} run ${norm(run[2])}`,
          "command",
          run[1] === run[3],
        );
    }
  }
  return gates;
}

/** Commands a row states: the backticked spans, which is how this plugin writes them. */
function statedCommands(content: string): string[] {
  const spans: string[] = [];
  const re = /`([^`\n]{2,60})`/g;
  let m = re.exec(content);
  while (m) {
    const span = m[1]?.trim();
    if (span && /^[A-Za-z][A-Za-z0-9_.@:/-]*(?:[ =][^\s`]+)*$/.test(span))
      spans.push(span);
    m = re.exec(content);
  }
  return spans;
}

// The capture group identifies package script runners that can forward options.
const RUNNER =
  /^(?:(bun(?: run)?|npm run|pnpm run|yarn)|bunx|npm exec|pnpm exec|make|task)\s+/;

/** Strip the runner so `bun run test` and the script named `test` are the same thing. */
function runners(span: string): string[] {
  const form = norm(span);
  const stripped = form.replace(RUNNER, "");
  return stripped && stripped !== form ? [form, stripped] : [form];
}

/**
 * The labels that vouch for a declaration: every gate in its GROUP. A script
 * declaration states its name and its command together, so `--prod` written in
 * the command vouches for `--prod` in the row. Grouping is independent of
 * `where`. A file-wide group would let one recipe or step borrow operands
 * from another command in the same file.
 */
function vouchingGates(gate: Gate, gates: Gate[]): Gate[] {
  return gates.filter((g) => g.group === gate.group);
}

/** Require the legacy operand run on the same form and label that supply
 * literal evidence. Every new witness was already eligible. */
function legacyCovers(form: string, hit: Gate, witness: Gate): boolean {
  const at = form.indexOf(hit.label);
  if (at < 0) return false;
  const operand = tokens(
    `${form.slice(0, at)} ${form.slice(at + hit.label.length)}`,
  );
  if (operand.length === 0) return true;
  const declared = tokens(witness.label);
  for (let i = 0; i + operand.length <= declared.length; i++) {
    if (operand.every((word, j) => declared[i + j] === word)) return true;
  }
  return false;
}

function hasPrefix(args: string[], prefix: string[]): boolean {
  return prefix.every((arg, i) => args[i] === arg);
}

// Compatibility uses lexical boundaries. Binding values requires the
// receiving command's option grammar.
function flagShaped(arg: string): boolean {
  return /^--?[A-Za-z]/.test(arg);
}

/** Exact arguments, with one allowance for an appended marker or an exact
 * repeat of the final flag-led group. */
function directMatch(args: string[], declared: string[]): boolean {
  if (!hasPrefix(args, declared)) return false;
  const tail = args.slice(declared.length);
  if (tail.length === 0) return true;
  if (declared.includes("--")) return false;
  if (tail.length === 1 && tail[0] === "--") return true;
  const lastFlag = declared.findLastIndex(flagShaped);
  return (
    lastFlag > 0 &&
    tail.length === declared.length - lastFlag &&
    hasPrefix(tail, declared.slice(lastFlag))
  );
}

/** A wrapper tail must be a prefix of the script body's option tail and end
 * at a lexical option boundary. A marker in the body ends that option tail. */
function forwardedMatch(args: string[], body: string[]): boolean {
  const firstFlag = body.findIndex((arg, i) => i > 0 && flagShaped(arg));
  const marker = body.indexOf("--");
  if (firstFlag < 0 || (marker >= 0 && marker < firstFlag)) return false;
  const options = body.slice(firstFlag, marker < 0 ? body.length : marker);
  const next = options[args.length];
  return hasPrefix(options, args) && (next === undefined || flagShaped(next));
}

/** VETO 3: the command span needs a literal witness before it can be stripped. */
function operandSettled(span: string, gate: Gate, group: Gate[]): boolean {
  const args = literalCommandArgs(span);
  if (!args || !gate.args) return false;
  if (gate.kind !== "command" && gate.args.length !== 1) return false;
  const [form, stripped] = runners(span);
  if (directMatch(args, gate.args) && legacyCovers(form, gate, gate))
    return true;

  // A runner can name a declared alias. A command body needs its own
  // executable in the same position.
  const runner = RUNNER.exec(span);
  if (!runner || !stripped || gate.kind === "command") return false;
  const invocation = args.slice(runner[0].trim().split(" ").length);
  if (invocation[0] !== gate.args[0]) return false;
  const tail = invocation.slice(1);
  if (tail.length === 0 || (tail.length === 1 && tail[0] === "--"))
    return legacyCovers(stripped, gate, gate);
  if (gate.kind !== "script" || !runner[1]) return false;

  const forwarded = tail[0] === "--" ? tail.slice(1) : tail;
  if (forwarded.includes("--")) return false;
  return group.some(
    (body) =>
      body.kind === "command" &&
      body.args !== null &&
      forwardedMatch(forwarded, body.args) &&
      legacyCovers(stripped, gate, body),
  );
}

// Matching is positional, never substring. A gate named `all` must not refuse a
// row that says `install all deps`, and `test` must not refuse a row about
// "the test suite". So a single-word gate (a script name, a make target) only
// matches the OPERAND position — the first token after the runner is stripped —
// and a multi-word gate (a declared command) matches whole.
//
// Every match is returned, not the first: which file `git ls-files` lists
// first is not evidence, and a span declared in a CI step AND in a manifest
// script rests on both. An empty result means the span states no declared
// command.
function gateHits(span: string, gates: Gate[]): Gate[] {
  const out: Gate[] = [];
  for (const form of runners(span)) {
    const first = form.split(" ")[0] ?? "";
    for (const g of gates) {
      if (out.includes(g)) continue;
      if (form === g.label) out.push(g);
      else if (!g.label.includes(" ") && first === g.label) out.push(g);
      else if (
        g.label.includes(" ") &&
        (form.startsWith(`${g.label} `) || form.endsWith(` ${g.label}`))
      )
        out.push(g);
    }
  }
  return out;
}

/**
 * The assertions in a normalised text: the fragments left after splitting on the
 * sentence boundaries, minus the ones that state nothing.
 *
 * "States nothing" is the FILLER test, not a length: a 16-character
 * cutoff dropped
 * `Never` from `Never \`npm run deploy\`.` and an empty list was then read as proof that
 * the whole candidate was restatable. A short fragment is where a prohibition, a
 * window or a number lives; punctuation and "ship with" are what a fragment has
 * to be before it is ignored.
 *
 * A split never falls inside a figure. Splitting `1.5` at its dot produced two
 * claims that each matched their own sentence and reassembled into a figure the
 * tree never states, and the same fragments let a claim end mid-number in the
 * tree. The boundary waits for `figureExtent`'s figure run to end — including
 * the sentence dot a figure ends on, which the splitter treats as run territory
 * even though the figure's canonical value excludes it
 * (`numericTokens("The cost is 11.")` is `["11"]`). A claim that
 * therefore spans a sentence boundary is fail-open: a longer claim is harder to
 * match, so the rule can only remove refusals.
 */
function claims(text: string): string[] {
  const out: string[] = [];
  for (const part of splitClaims(text)) {
    const c = part.trim();
    if (!c) continue;
    const words = c.split(/[^a-z0-9']+/).filter(Boolean);
    if (words.length === 0) continue;
    if (words.every((w) => FILLER.has(w))) continue;
    out.push(c);
  }
  return out;
}

/** The assertion boundaries, minus a `.` that sits inside a figure run. */
function splitClaims(text: string): string[] {
  const parts: string[] = [];
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c !== 46 && c !== 59 && c !== 58 && c !== 10) continue;
    if (c === 46 && figureExtent(text, i)) continue;
    parts.push(text.slice(from, i));
    from = i + 1;
  }
  parts.push(text.slice(from));
  return parts;
}

/**
 * Does a sentence that states one of `commands` also FORBID it? Judged on those
 * sentences alone: the manifest says a command exists, so "Never run `x`" is a
 * claim the manifest does not make, while a prohibition in an unrelated clause is
 * that clause's business and the claim check handles it.
 *
 * The bare words are here because `polaritySigns` reads `never` as a modifier
 * that needs a verb, and "Never `npm run deploy`." has the verb inside a code
 * span. A closed list, answering one closed question, over a decision that can
 * now only decline to refuse.
 */
function forbidsCommand(content: string, commands: string[]): boolean {
  for (const sentence of content.split(/[.;:\n]+/)) {
    if (!commands.some((c) => sentence.includes(c))) continue;
    if (
      negated(sentence) ||
      /\b(never|avoid\w*|prohibit\w*|forbid\w*)\b/i.test(sentence)
    )
      return true;
  }
  return false;
}

/**
 * Polarity-scope edges: `isBoundary` minus the newline. The haystack keeps
 * hard-break newlines for the coverage walk, and the polarity walk steps over
 * them so its span is the same text the pre-newline build compared — the
 * caller flattens the newlines before applying the cue list. This walk can
 * only decline, and re-scoping it would ADD refusals — the direction this
 * file never moves.
 */
function isSentenceEdge(code: number): boolean {
  return code !== 10 && isBoundary(code);
}

/** The whole sentence around `start .. start+len`, with the offset it starts at. */
function sentenceSpan(
  text: string,
  start: number,
  len: number,
): { text: string; at: number } {
  let a = start;
  while (a > 0 && !isSentenceEdge(text.charCodeAt(a - 1))) a--;
  let b = start + len;
  while (b < text.length && !isSentenceEdge(text.charCodeAt(b))) b++;
  return { text: text.slice(a, b), at: a };
}

/**
 * VETO 1b: does this prefix WARN AGAINST the claim that follows?
 *
 * `Stop assuming the cache supports TTL expiration.` contains the affirmative
 * sentence `The cache supports TTL expiration.` as the object of `stop assuming`.
 * A substring test plus cue equality merges a warning with the claim it warns
 * against, because the cue list carries neither `stop` nor `drop` — and neither
 * does `polaritySigns`, so widening it the way an earlier round tried does not
 * catch this either. Measured on 05482ba: both `Stop assuming X` and `Drop the
 * assumption that X` matched `X` as restatable.
 *
 * The veto reads the words between the sentence start and the hit, not the whole
 * sentence, and that is what keeps it cheap in refusals. `The parser drops stale
 * entries.` states its claim and keeps its refusal, because `drops` there governs
 * `stale entries`, not a following assertion; the ambiguous verbs are therefore
 * veto words only when a claim noun follows them. Every veto declines to refuse,
 * which is the direction this file fails safe in.
 */
const WARNS_AGAINST = new RegExp(
  // One alternation, ONE shared tail. Written as three separate alternatives
  // each ending in `$`, only the last would be anchored and the first would
  // match any sentence that merely contains `stop` anywhere — measured, and it
  // cost the refusal from `The job stops at midnight and the cache supports TTL
  // expiration.`, which states its claim plainly.
  "(?:" +
    // A deterrent verb needs no framing: what follows is being warned against.
    "\\b(?:stop|stops|stopped|stopping|cease|ceases|ceased|quit|quits|quitting|beware|caution\\w*)\\b" +
    // An ordinary verb becomes a deterrent only with a claim noun behind it.
    "|\\b(?:drop|drops|dropped|dropping|discard\\w*|dismiss\\w*|reject\\w*|forget|forgets|forgot|forgetting|ignor\\w*|overlook\\w*)\\b\\s+(?:the|your|this|an|any)\\s+(?:assumption|assumptions|idea|ideas|notion|notions|belief|beliefs|thinking|fact)\\b" +
    // Claim verbs govern whatever follows them, framed or not.
    "|\\b(?:assume|assumes|assumed|assuming|believ\\w*|think|thinks|thought)\\b" +
    // Optional `that`, then nothing: the claim starts here.
    ")\\s*(?:that\\s*)?$",
  "i",
);

function warnsAgainst(prefix: string): boolean {
  return WARNS_AGAINST.test(prefix);
}

/**
 * Does a hit cover every figure it touches, whole? A clause ending at the `3`
 * of `3.12`, or starting at the `5` of `30.5`, cuts a figure in half, and the
 * half re-tokenizes as a whole figure the tree never states: `3` is not in a
 * README that says `Requires Python 3.12`, it is what slicing leaves behind.
 * Word boundaries do not settle this — `.` is a word character to the tokenizer
 * and a sentence boundary to the claim splitter, and the two disagree exactly
 * inside a number. So a hit is admitted only when no figure run crosses either
 * edge, which makes a half-figure unrepresentable rather than merely unvouched.
 * The edges are `figureExtent`'s, from `core/tokenize.ts` — the same definition
 * `numericTokens` compares with, so the boundary this veto admits and the set
 * the refusal vouches cannot disagree.
 */
function hitCoversFigures(hay: string, start: number, end: number): boolean {
  for (const pos of [start - 1, end]) {
    const run = figureExtent(hay, pos);
    if (run && (run.start < start || run.end > end)) return false;
  }
  return true;
}

/**
 * Where the tree states `clause` as its own words, in a sentence of the same
 * polarity. -1 means "not available".
 *
 * A bare `indexOf` matches INSIDE the opposite
 * assertion. With `We do not use tabs for indentation.` in the README, the
 * candidate `Use tabs for indentation.` was refused as available, so the store
 * would have held the reversal of the rule the gate had just read. A hit now
 * has to
 *   - begin and end on a word boundary: `use tabs` is not a hit inside
 *     `abuse tabs`; and
 *   - sit in a sentence that shares the clause's polarity. Negation the tree
 *     carries and the clause drops is a reversal, not a restatement; and
 *   - not be the object of a warning. `Stop assuming X.` states `X` only to
 *     reject it, and no polarity test of any breadth sees that (VETO 1b).
 * A reversed clause is not evidence of availability, and every uncertainty in
 * this file keeps the candidate.
 */
function findClause(hay: string, clause: string, start = 0): number {
  const reversed = cueNegated(clause);
  for (let from = start; ; ) {
    const i = hay.indexOf(clause, from);
    if (i < 0) return -1;
    const before = i > 0 ? hay.charCodeAt(i - 1) : 32;
    const after =
      i + clause.length < hay.length ? hay.charCodeAt(i + clause.length) : 32;
    const sentence = sentenceSpan(hay, i, clause.length);
    if (
      !/\w/.test(String.fromCharCode(before)) &&
      !/\w/.test(String.fromCharCode(after)) &&
      hitCoversFigures(hay, i, i + clause.length) &&
      // The predicate reads the walked span with newlines flattened to
      // spaces: the span walks hard breaks exactly as the pre-newline build
      // walked spaces, and `NEGATION`'s bigram cues (`instead of`,
      // `rather than`) match a literal space only. Tested on the raw span, a
      // cue split by a hard break reads as no cue, the equality agrees
      // against it, and the veto that catches a reversal goes blind.
      cueNegated(sentence.text.replace(/\n/g, " ")) === reversed &&
      // A later occurrence may state the claim plainly, so a vetoed hit is
      // skipped rather than ending the search.
      !warnsAgainst(hay.slice(sentence.at, i))
    )
      return i;
    from = i + 1;
  }
}

/**
 * Assertion edges for the coverage test: the boundaries `claims()` splits a
 * candidate on, MINUS the comma. An `if` or an `unless` before a comma scopes
 * over what follows it, so a row that keeps only the consequence has dropped
 * the operator that decided it, and the comma must not hide that from the
 * comparison. The polarity veto keeps the comma as an edge on purpose: it can
 * only decline, and re-scoping it there would move every polarity decision
 * in the file.
 */
function isAssertionEdge(code: number): boolean {
  return (
    code === 46 || // .
    code === 59 || // ;
    code === 58 || // :
    code === 10 || // a hard break: norm() leaves only hard breaks as \n
    code === 0 // the file joiner
  );
}

/** Does any word here carry a claim — anything outside FILLER? */
function statesClaim(text: string): boolean {
  return text.split(/[^a-z0-9']+/).some((w) => w !== "" && !FILLER.has(w));
}

/**
 * Does the matched region cover the WHOLE assertion the tree states, modulo
 * FILLER? Containment is a substring relation and a row's claim is never
 * longer than the tree's sentence, so containment alone licenses every row
 * that DROPS material scoping over the span it matched: the condition of
 * "route to the canary only when the flag is set", the frequency of "rebuild
 * weekly", the `not` of a prohibition whose cue the row replaced with one of
 * its own. A refusal on such a row destroys the rule the session brought.
 * The sentence around a hit was already computed and reduced to one polarity
 * bit; here the whole of it is compared instead: every tree word outside the
 * region must be FILLER, or the row states something the tree does not and
 * is kept. A region that ends on its own terminator stops the forward walk —
 * the claim consumed its sentence's final `.`, so the tree's next sentence is
 * a separate assertion, not dropped material.
 */
function coversAssertion(
  hay: string,
  region: { start: number; end: number },
): boolean {
  let a = region.start;
  while (a > 0 && !isAssertionEdge(hay.charCodeAt(a - 1))) a--;
  let b = region.end;
  if (!isAssertionEdge(hay.charCodeAt(region.end - 1))) {
    while (b < hay.length && !isAssertionEdge(hay.charCodeAt(b))) b++;
  }
  return (
    !statesClaim(hay.slice(a, region.start)) &&
    !statesClaim(hay.slice(region.end, b))
  );
}

/**
 * Is the text between two matched claims nothing but assertion punctuation and
 * whitespace? The file joiner breaks contiguity on purpose: two claims from two
 * files are not one statement.
 */
function gapIsPunctuation(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 0) return false;
    if (isBoundary(c) || c === 32 || c === 9) continue;
    return false;
  }
  return true;
}

/**
 * The region where the tree states `clauses` as ONE contiguous assertion, or
 * null: each in the candidate's order, with nothing between one and the next
 * but assertion punctuation and whitespace. The region is part of the answer:
 * the figures a refusal vouches for are the ones the cited passage states.
 *
 * Matching every claim somewhere in the tree is not enough — two sentences can
 * conspire. With `Staging export pool: cobalt-workers.` and `Production export
 * pool: ask operations at rollout.` tracked, both halves of the candidate
 * `Production export pool: cobalt-workers.` exist, but the pairing is the
 * candidate's and not the tree's, and the pairing is the fact the session
 * brought. Reassembled figures fail the same way, one level down.
 *
 * Order is part of the claim: a later half found only BEFORE the earlier one is
 * not the tree stating it. The search takes the earliest admissible hit and
 * skips a hit the gap disqualifies instead of ending there, so every
 * uncertainty — including this check's own greediness — declines a refusal,
 * which is the direction this file fails safe in.
 */
/** The retry is bounded by the haystack: the total bytes walked across every
 * anchor is a multiple of the haystack length, never an N-repeated-claim
 * multiplier. When the budget runs out the search returns null — fail-open —
 * which is the safe direction: a kept row is a duplicate, a wrong refusal is
 * a lost fact. The bound is per check() call (both call sites share it). */
function restatedContiguously(
  hay: string,
  clauses: string[],
  regionCovers: (region: { start: number; end: number }) => boolean,
  retryWalk?: { walked: number; budget: number; steps: number },
): { start: number; end: number } | null {
  if (hay === "") return null;
  const retry = retryWalk ?? {
    walked: 0,
    budget: 2 * Math.max(hay.length, 1),
    steps: 0,
  };
  const charge = (from: number, to: number): boolean => {
    retry.walked += to - from;
    return retry.walked <= retry.budget;
  };
  // The first clause's earliest hit is not an adjudication: the region it
  // roots in may surround the claim with material that fails coverage,
  // while a later occurrence states it plainly. The outer cursor only
  // advances, so the clause-1 scan work telescopes over the retry loop.
  for (let from = 0; ; ) {
    const first = findClause(hay, clauses[0], from);
    if (first < 0) return null;
    if (!charge(from, first)) return null;
    const region = assembleFrom(hay, clauses, first, charge, retry);
    if (retry.walked > retry.budget) return null;
    if (region !== null && regionCovers(region)) return region;
    from = first + 1;
  }
}

/** Assemble a region of `clauses` from an already-valid first hit. Returns
 * null when any later clause finds no valid hit or the gap is not
 * punctuation — the caller retries from the next first-clause occurrence. */
function assembleFrom(
  hay: string,
  clauses: string[],
  anchor: number,
  charge: (from: number, to: number) => boolean,
  retry: { walked: number; budget: number; steps: number },
): { start: number; end: number } | null {
  let prevEnd = anchor + clauses[0].length;
  let cursor = anchor + 1;
  for (let i = 1; i < clauses.length; i++) {
    const clause = clauses[i];
    let hit = -1;
    for (let from = cursor; ; ) {
      retry.steps++;
      const j = findClause(hay, clause, from);
      if (j < 0) {
        // No hit in the tail — the scan covered the remaining bytes.
        charge(cursor, hay.length);
        break;
      }
      if (!charge(from, j)) return null;
      if (gapIsPunctuation(hay.slice(prevEnd, j))) {
        hit = j;
        break;
      }
      // A gap that contains a non-punctuation character is not punctuation
      // for any later hit either — the later gap extends the same non-punct
      // prefix — so no later hit can assemble this region. Bail the anchor
      // instead of re-walking every remaining hit.
      return null;
    }
    if (hit < 0) return null;
    cursor = hit + 1;
    prevEnd = hit + clause.length;
  }
  return { start: anchor, end: prevEnd };
}

export interface AvailabilityIndex {
  /** Null means "cannot tell, or cannot prove": the candidate is kept. */
  check(content: string): AvailabilityVerdict | null;
  /**
   * For evidence: what the tree scan actually read. `capped` means the byte
   * budget ran out before the tracked list did. It is telemetry only, never a
   * verdict input: both rules assert PRESENCE ("the tree states this"), so a
   * truncated scan can only lower the refusal rate, never raise a false refusal.
   */
  scanned(): {
    files: number;
    bytes: number;
    tracked: boolean;
    capped: boolean;
    /** The total bytes the restated-clause retry walked in the last check()
     * call — how much of the haystack the later-occurrence retry re-scanned.
     * Telemetry only, never a verdict input. */
    retryWalked: number;
    /** The number of inner-loop iterations the retry ran in the last check()
     * call. This is the direct read on "the retry is bounded": each iteration
     * re-scans the tail from a new cursor, so an unbounded retry shows up as a
     * step count that grows with the number of repeated sections, not with the
     * haystack. Telemetry only, never a verdict input. */
    retrySteps: number;
  };
}

/**
 * One index per capture pass: git is asked once, the byte budget is shared by
 * every candidate in the pass, and the gate declarations are read once.
 */
export function availabilityIndex(
  repoDir: string | undefined,
  scanBudget = DEFAULT_SCAN_BUDGET,
): AvailabilityIndex {
  // The last check() call's retry walk, recorded per index. The index is
  // per capture pass, so this is pass-scoped telemetry mirroring scanned().
  let lastRetryWalked = 0;
  let lastRetrySteps = 0;
  if (!repoDir) {
    return {
      check: () => null,
      scanned: () => ({
        files: 0,
        bytes: 0,
        tracked: false,
        capped: false,
        retryWalked: 0,
        retrySteps: 0,
      }),
    };
  }
  const files = listed(repoDir);
  if (files === null) {
    return {
      check: () => null,
      scanned: () => ({
        files: 0,
        bytes: 0,
        tracked: false,
        capped: false,
        retryWalked: 0,
        retrySteps: 0,
      }),
    };
  }
  const gates = parseGates(repoDir, files);
  const ranked = [...files]
    .filter((f) => !skipPath(f) && TEXT_EXTENSIONS.has(extOf(f)))
    .sort((a, b) => {
      const pa = PRIORITY.indexOf(extOf(a));
      const pb = PRIORITY.indexOf(extOf(b));
      const ra = pa === -1 ? PRIORITY.length : pa;
      const rb = pb === -1 ? PRIORITY.length : pb;
      return ra - rb || (a < b ? -1 : 1);
    });

  let haystack = "";
  const slices: Slice[] = [];
  let bytes = 0;
  let loaded = 0;
  // Set only when a file is actually SKIPPED, which is what the field claims: a
  // final file that pushes the total past the cap sets nothing, because nothing
  // was left behind. `bytes` counts decoded characters, not octets on disk — the
  // budget is a work bound, not a disk measurement.
  let capped = false;
  for (const file of ranked) {
    if (bytes >= scanBudget) {
      capped = true;
      break;
    }
    const text = readTracked(repoDir, file);
    if (text === null) continue;
    const n = norm(text);
    if (!n) continue;
    const start = haystack.length;
    haystack += n + "\u0000";
    slices.push({ file, start, end: haystack.length });
    bytes += text.length;
    loaded++;
  }

  const fileAt = (offset: number): string => {
    for (const s of slices)
      if (offset >= s.start && offset < s.end)
        return relative(repoDir, join(repoDir, s.file)) || "?";
    return "?";
  };

  return {
    check(content: string): AvailabilityVerdict | null {
      // Matching PART of a candidate does not
      // establish the WHOLE fact is available. Both rules used to refuse on
      // one hit, which lost new facts riding a restated fragment — exactly
      // the rows this gate exists to preserve:
      //   - a README rule + "; Finance confirmed the supplier rate is 1900"
      //     refused on the old clause;
      //   - "Never run `npm run deploy` until finance confirms approval code
      //     BLUEBIRD" refused because the manifest declares `deploy`, although
      //     the restriction and the code appear nowhere.
      // A refusal requires EVERY assertion the candidate makes to be restatable.
      // A refusal demands a claim to restate. An empty candidate has none, and
      // `indexOf("")` succeeds everywhere: without this guard the vacuous hit
      // at the end of the haystack is read as evidence and the refusal cites
      // no file and no span. A candidate with nothing to restate is kept.
      lastRetryWalked = 0;
      lastRetrySteps = 0;
      const retryBudget = {
        walked: 0,
        budget: 2 * Math.max(haystack.length, 1),
        steps: 0,
      };
      const whole = normCandidate(content);
      if (whole === "") return null;
      const needed = claims(whole);
      if (needed.length === 0) needed.push(whole);
      // Evidence mirror of `whole` and of its claims, scrubbed WHILE THE
      // TEXT STILL HAS ITS CASE. `norm()` lowercases, and the prefix scrubber in
      // store/secrets.ts matches `AKIA[A-Z0-9]{16}` case-sensitively, so a span
      // normalised before scrubbing keeps a fully recoverable access key: the
      // logged `akia1234567890abcdef` uppercases straight back to the secret
      //. Redacting `avail.matched` later cannot recover what
      // normalisation already destroyed, so this is the only place it can be
      // done. Verdict logic reads `needed`, never these. The refusal cites
      // EVERY claim it credited, so the audit line can replay the decision
      // without re-running the matcher.
      const safeWhole = normCandidate(redactSecrets(content));
      const safeClaims = claims(safeWhole);
      if (safeClaims.length === 0) safeClaims.push(safeWhole);
      // A refusal here claims the tree states EVERY figure the candidate
      // states AND states the whole candidate as one contiguous assertion.
      // Neither follows from matching each claim somewhere: `claims()` splits
      // on `.` and `:` used to split `1.5 seconds` into `1` and `5`, and a label
      // from one line could be joined to a value from another; the splitter now
      // keeps a figure whole, so what remains to prove is that the tree states
      // the claims as ONE contiguous assertion.
      //
      // The figures are checked against the MATCHED REGION, not the whole
      // tree. `The budget is 1, 5 seconds of margin.` chains across its comma
      // and matches a row saying `1.5 seconds`; a `Node 1.5` in another file —
      // or another sentence of the same file, which is why the whole file is
      // not the scope either — is not the passage being cited, and cannot
      // vouch for the figure the refusal claims it states.
      const region = haystack
        ? restatedContiguously(
            haystack,
            needed,
            (r) => coversAssertion(haystack, r),
            retryBudget,
          )
        : null;
      lastRetryWalked = retryBudget.walked;
      lastRetrySteps = retryBudget.steps;
      if (
        region &&
        figuresWithin(
          content,
          new Set(numericTokens(haystack.slice(region.start, region.end))),
        )
      ) {
        return {
          reason: "in_tracked_file",
          where: fileAt(region.start),
          matched: safeClaims.join("; ").slice(0, 120),
        };
      }
      // Declared gate. A LENGTH test is never the question: a short
      // residual is not a restatement, so "`npm run deploy` wipes the
      // staging database." must not refuse against a manifest that says only
      // that `deploy` runs rsync. Nor may information be thrown away BEFORE
      // deciding:
      //   - every command span was stripped after ONE declared gate was found,
      //     so "Before `npm run deploy`, run `aws sso login --profile prod`."
      //     refused with the undeclared AWS prerequisite erased from the row;
      //   - an EMPTY claim list counted as proof, so "Never `npm run deploy`."
      //     refused with its only claim — `never` — dropped as too short.
      // A gate refusal needs all three, each positively established:
      //   1. every command span the row states is declared AS A RUN — the
      //      literal arguments match a declaration in order, including the
      //      narrow allowances in operandSettled. Undeclared arguments or a
      //      different order or pairing keep the row;
      //   2. what survives stripping them is nothing but FILLER — the bare
      //      mention "ship with X", which is what the manifest does declare; or
      //   3. otherwise, every assertion left in it is one the tracked files
      //      state themselves.
      // The refusal settles WORDS, never the row's PAIRING: nothing here asks
      // which command the row pairs its restated prose with. Prose the tree
      // states unscoped is a general rule, and pairing a general rule with a
      // declared command states an application of what is already recorded,
      // not a new claim — so a whole-sentence verbatim restatement settles
      // against every command the tree declares, including one whose activity
      // it does not describe. Verbatim restatement of the residual is the
      // sufficient bar. Where the tree states the association INSIDE one of
      // its own sentences, beside a different command, those command words
      // are dropped material and the coverage test below declines: the row
      // keeps. Where the tree states the association as a heading, `norm()`
      // makes the heading a separate assertion, coverage passes, and the
      // refusal stands against the tree's own scoping — a known, accepted
      // limit of the bar.
      const spans = statedCommands(content);
      const hits = spans.map((s) => gateHits(s, gates));
      if (hits.some((h) => h.length > 0)) {
        // VETOES. The manifest states that a command EXISTS. It does not
        // state that the command is safe, allowed, or finished, and it carries
        // no figure. So a sentence that forbids the command, or a number the
        // command does not carry, is a claim the declaration cannot answer.
        //
        // These REMOVE a refusal and never add one. A removed refusal costs one
        // redundant row; a refusal that should have been removed costs a fact
        // the store cannot rebuild. That asymmetry is the whole point of the
        // veto-only shape: the vocabulary never has to be perfect, because a
        // miss keeps the row instead of deleting it.
        if (forbidsCommand(content, spans)) return null;
        // VETOES 2 AND 3, per span and per declaration. A span settles
        // against ONE declaration that carries BOTH dimensions: every figure
        // the span states appears among the figures of that declaration's
        // group, and the literal argument check has a witness in that same
        // group. Figures ask set membership, while operands preserve spelling
        // and order. Every match is considered on its own, with figures
        // confined to its declaration group. A row that spells
        // `npm run deploy --replicas 3` against
        // `"deploy": "deploy-tool publish --replicas 3"` settles against the
        // deploy declaration, whose command carries the figure, instead of
        // the bare name, which carries none and kept the row for the wrong
        // reason. The comparison text is still the DECLARED command, never
        // the candidate's spans: a span carrying `--timeout 5000` would vouch
        // for its own figure, and the declaration, not the row, is what must
        // vouch for a number.
        const settledBy: Gate[][] = spans.map(() => []);
        for (let i = 0; i < spans.length; i++) {
          for (const g of hits[i]) {
            const group = vouchingGates(g, gates);
            const known = new Set<string>();
            for (const witness of group)
              for (const n of numericTokens(witness.label)) known.add(n);
            if (!figuresWithin(spans[i], known)) continue;
            if (operandSettled(spans[i], g, group)) settledBy[i].push(g);
          }
          // No declaration carries the span — undeclared, or operands or
          // figures the declaration does not state. The strip below removes
          // the ENTIRE span, so what the span carries has to be settled here
          // or it is erased before anything reads it.
          if (settledBy[i].length === 0) return null;
        }
        let residual = content;
        for (const span of spans) residual = residual.split(span).join(" ");
        const rest = claims(normCandidate(residual));
        const restRegion =
          rest.length === 0
            ? null
            : restatedContiguously(
                haystack,
                rest,
                (r) => coversAssertion(haystack, r),
                retryBudget,
              );
        lastRetryWalked = retryBudget.walked;
        lastRetrySteps = retryBudget.steps;
        // The prose the declarations do not answer settles against the tree on
        // the same terms as the tracked path: the region must cover the whole
        // assertion, so a residual that drops a scoping operator keeps the row.
        if (rest.length === 0 || restRegion !== null) {
          // A figure outside every quoted command is prose, and prose settles
          // against the passage this refusal cites for it — the same region
          // the tracked path answers with. A figure no cited passage states is
          // a claim the tree does not make, and where there is no region at
          // all nothing vouched for the prose: both keep the row.
          const outside = numericTokens(residual);
          if (outside.length > 0) {
            if (restRegion === null) return null;
            const stated = new Set(
              numericTokens(haystack.slice(restRegion.start, restRegion.end)),
            );
            if (!outside.every((n) => stated.has(n))) return null;
          }
          // Cite the declarations that settled each command span and the
          // tracked passage that settled any remaining prose.
          const cited: string[] = [];
          for (const s of settledBy)
            for (const g of s)
              if (!cited.includes(g.where)) cited.push(g.where);
          if (restRegion !== null) {
            const file = fileAt(restRegion.start);
            if (!cited.includes(file)) cited.push(file);
          }
          return {
            reason: "declared_gate",
            where: cited.join(", "),
            matched: safeWhole.slice(0, 120),
          };
        }
      }
      return null;
    },
    scanned: () => ({
      files: loaded,
      bytes,
      tracked: true,
      capped,
      retryWalked: lastRetryWalked,
      retrySteps: lastRetrySteps,
    }),
  };
}
