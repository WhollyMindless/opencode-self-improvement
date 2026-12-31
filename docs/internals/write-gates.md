# Write gates and promotion evidence

A memory is a claim about your code, so it is checked the way a pull request
is: does the reference resolve, is something already on file stale, is it a
duplicate, and does it land or come back with a reason. The four gates and the
undo contract stay in the README. This file is what the audit trail keeps, and
what an update carries with it.

## Temporary instructions in automatic capture

Use `[session-only] Skip the slow delivery tests.` for an explicit
[session](../STYLE.md#session) limit. Put the marker first, followed
by whitespace or the end of the message. Matching ignores case and leading
whitespace. A colon, quotation marks or Markdown around the marker prevent
a match. The marker covers the whole user message, including later lines
and headings.

Capture checks message roles before cropping the transcript. It skips
model extraction for a marked window, including at
[compaction](../STYLE.md#compaction). This also protects a late assistant
reply at the start of the next batch. Look for `auto_capture_skipped`
with `reason=session_only`.

A user can queue a new request before an earlier reply finishes, even
between parts of a reply. The host does not identify which request owns
each part. After a marker, capture therefore omits assistant text while
the session's in-memory history is retained. This includes unrelated
replies. Bounded extraction can resume on unmarked user text once the
marker leaves the last 40 user messages or an independent batch starts
with `captureDelta`. Short unmarked messages accumulate until the rendered
batch reaches the usual 200 characters. OpenCode's sampling lock and
matching capture profiles can send the whole conversation. Those routes stay
off for the rest of that in-memory history, even if the marker disappears.
A fresh session starts independently.

For these full-history calls, capture checks the user messages again
immediately before dispatch and before accepting the result. Changed or
unreadable history discards the attempt without advancing the cursor
(`history_changed`). An already dispatched request still counts toward cost.
OpenCode can restore recent messages from a compaction checkpoint without
showing them to capture. A checkpoint with retained text or a reply before
the next user message disables full-history extraction while it remains
visible (`hidden_history`), even if no marker is visible. Bounded extraction
omits that reply and can still process subsequent user turns.

A checkpoint rendered as a user message at the next compaction is still
history. Neither its summary nor retained messages supply guidance.
Full-history checks compare live user messages with a live snapshot,
since rendered tool results can also look like user messages. A compaction
that replaces the live history mid-call can discard a paid result.

OpenCode may render a skill before your message. Capture checks each
user text part before joining them. A marked part excludes the whole
message. After a rendered checkpoint, even background notices can look
like user messages. Capture omits all later assistant replies in that
rendered batch. A structured transcript can resume at the next user turn.
When a marker has been observed or the batch contains hidden history,
capture checks unmarked requests against the live user messages before
using them. This prevents a background command's output from becoming
a user rule. Capture ignores generated parts marked as synthetic, even in
older user messages. A changed or missing message can also be lost. A background
notice after a checkpoint blocks full-history extraction while the notice
is present. Bounded extraction can still use the confirmed user messages.

Tool results can arrive after another [prompt](../STYLE.md#prompt) is
queued. The host does not identify which message started each tool.
Once capture sees the marker, it stops mining that session's in-memory
tool history, including later results and file attribution, for as long
as that history is retained. This can also withhold unrelated failures.
With `captureOnSignal` enabled, tool calls can no longer trigger capture
in that history. A guided user statement can still trigger it. Tool logs
and explicit writes are unchanged. A tool call can still count as
engagement and its ID can appear in the audit references for an
independent rule. These checks do not copy the tool's output into it.

Only separate unmarked user messages can supply deterministic guided
rules when that option is enabled. Put lasting rules in a separate
message and save them explicitly if they must persist.

The guarantee is exclusion from automatic storage. Volatile recall
depends on capture running and the usual checks. Capture keeps at most
`captureMax` recent marked messages and accepts redacted, flattened
bodies of 20–600 characters. A refusal never falls back to durable storage.
The host still sees the conversation. Explicit saves, later unmarked
restatements by the user or assistant, and host summaries that omit the
marker are outside this boundary.

### Best-effort English detection

“For this [session](../STYLE.md#session) only, skip the slow test” should leave the standing test
policy intact. Capture asks for a separate row marked `session: true`. A
recognized temporary instruction can also be identified from the user's
words when the extractor copies the qualifier but omits the flag.

Only the matching user text can enter the current session's volatile
context. A flagged candidate without a matching sentence is withheld.
Neither path creates a durable row. The session fact expires at [compaction](../STYLE.md#compaction),
eviction or restart. The automatic `session_scoped` receipt omits the text.
Explicit `memory_remember` session saves still record their text in evidence.

Use a separate sentence for a standing rule and a separate heading for
a temporary list. A Markdown heading such as `## For this session only`
covers its section, including subheadings, until a heading of the same
or higher level. A plain or emphasized label at the start of a block
covers the next paragraph or list, including indented continuations and
blank lines between bullets.

A trailing “Just for this session.” in a paragraph applies to the
preceding instruction. Capture also withholds the next sentence in that
paragraph from durable storage unless it opens with a standing policy
marker such as “Always” or “Never”. If a sentence mixes lifetimes, as in
“Always run unit tests, but just for this session, skip the slow ones,”
the standing rule may be withheld too.

A limit in an extraction alone cannot create a session fact. Independent
agent findings and failure lessons can still describe session behavior
when they have no user quote, guidance flag or session flag and do not
match a temporary instruction. Their usual evidence checks still apply.

This safeguard recognizes explicit English limits. It can miss paraphrases
that lose both the flag and the qualifier, and it can mistake a description
of session behavior for an instruction. It cannot enforce what the assistant
does during the original turn.

## Explicit credential-only saves

If redaction leaves only placeholders, optional quotes, credential labels or
a Bearer prefix, `memory_remember` and `memory_update` refuse the write.
No session fact or durable row is added, and an update leaves the active row
unchanged. Look for `credential_only` in `memory_evidence ev=write_blocked`.
Save an environment variable name instead. Literal placeholders alone do
not trigger refusal. Mixed prose still goes through the usual redaction and gates.

## When the user asks for a memory

A memory the user asked for is tagged `user-stated`. To earn the tag, `memory_remember` or `memory_update` passes `userQuote`: the user's own words, copied from one message they typed in the current session. "Remember this" is enough, and "this" can refer to an earlier message. The quote must match, ignoring case and spacing. It needs at least 8 characters unless it is the whole message. The quote itself is not stored.

The host supplies the messages, leaving out text the user did not type. In OpenCode that excludes the agent's own text, tool output, injected memories, [compaction](../STYLE.md#compaction) summaries, files attached with `opencode run --file` and any session an agent started. If the host cannot supply them, or the quote does not match, the memory is not tagged and goes through the ordinary gates. The reply says so.

The match shows that the user typed those words. It cannot show that they meant them as a request to save this memory.

A tagged memory needs no code evidence. `memory_forget` keeps it, and an ordinary write never retires it as a side effect. `memory_update` and `memory_merge_review` can still replace it, because a fact the user stated can change. The old row stays recoverable with `memory_undo`. New wording needs its own quote to be tagged, while an update that keeps the wording keeps the tag.

## What promotion evidence samples

Promotion evidence keeps a bounded sample of call IDs: the ten most recent code-engagement calls, plus the latest gate check, the latest recorded gate FAIL/fix/PASS recovery, and the latest recorded tool FAIL/PASS retry (at most 16 distinct IDs). `evidence_refs_count` is the total number of recorded session calls before sampling, including non-code tools; the sampled IDs are audit pointers, not a complete history. Grounding and memory attribution still use the full in-memory ledger. Existing evidence day-files are left unchanged: this upgrade does not backfill, compact, or delete historical audit records.

## When a cited path stops existing

A settled claim about code must point at a file the repository has, so a write naming a missing path is refused with `ref_path_missing`. That check runs on writes only. A row that was correct when it was saved goes stale on its own the moment a later refactor moves the file, and nothing notices: recall keeps quoting a path the reader cannot open.

For a retired file, write the history lookup as a single backticked command, for example `git log -- bench/runners/append-cost-198.ts`. The gate verifies every such path against file names in the checkout’s available Git history from HEAD. A missing path or unavailable history refuses a settled write. Use the exact inline spelling shown above. A plain citation of the same path still needs a file in the current tree, and the repair report lists unverified pointers for a human. The command contributes no evidence that the file exists now. The usual grounding rules still apply.

`scripts/ref-fixer.ts` repairs the mechanical cases. The default is a dry run; `--apply` writes through the same gated update path as `memory_update`, so the old row is superseded rather than edited and `memory_undo` stays the recovery path. It repoints a path under two rules, and each is narrow for a specific reason:

1. **A scored rename.** Git records a rename scored at least `R90` whose chain ends at a file that exists today and whose basename is unchanged. The floor is measured rather than guessed: this repository's renames cluster at `R090`..`R100` — the domain restructure, where the only content change is the import lines inside the moved file — and the outliers below it (`R058`, `R072`, `R080`, `R086`, `R088`) are files git scored as renames after much of their content was rewritten. The basename matters because it is what a query matches on — `src/lock.ts` to `src/store/lock.ts` still says "lock", so the row stays findable by the words that found it before.
2. **A loose citation.** The path never existed anywhere in git history and exactly one tracked file ends with it: `gate/gate.ts` for `src/gate/gate.ts`. Both halves are load-bearing. Without the history check, a path the gate once refused as hallucinated would be handed a verified reference; without the single-candidate check, the fixer would pick a directory on the row's behalf.

Anything else is reported, never rewritten. A path occupied by more than one generation — moved away and recreated at the same path, in either order around the move — is one of those: rows written against each generation cite the same string and describe different files, and nothing in a row's text says which generation it belongs to. None of that is visible in a rename count. A file moved away, recreated and later deleted leaves no second rename record; a file deleted, recreated and then moved has the rename as its newest touch. Both are one path with two creations, so the check counts how many times history created each path — an add, or a rename or copy landing on it — and refuses above one. The count applies to every path the chain walks, destination included: move `src/lock.ts` to `legacy/lock.ts`, delete it, and commit something unrelated at `legacy/lock.ts`, and the chain ends on a file the original component never occupied. The report names whichever path is ambiguous, which need not be the one the row cites. A rename that also renamed the file (`src/logfmt.ts` to `src/core/logfmt/publish.ts`) changes what the sentence asserts, and a path that once existed and is gone was retired on purpose — a row about it is the record that it existed, and rewording that is a decision, not a repair.

The edit itself is span-based, not a substring replace. Only the references `checkablePathRefs` reports are touched, at the offsets they occupy. That is the safety property: a replace over the whole string also hits a ref nested inside a longer one (`gate/gate.ts` inside `src/gate/gate.ts` becomes `src/src/gate/gate.ts`) and rewrites absolute paths that the checker deliberately skips — so the gate could never refuse the damage, because it never sees those.

Two limits worth knowing before trusting a clean report. Rows are selected by repository key, defaulting to the current directory: rows stamped for another repository, and rows with no stamp at all, are never scanned, because no tree here owns their paths. And a repointed row can still be refused, with a reason that is informative rather than a bug — the row cites a second path the rules will not touch, or it is a `learning` or `blocker` row where a content change brings the symptom-first rule into play. Both are no-ops, listed with their reason, and a run with refusals exits non-zero so a scripted caller cannot read them as success.

## What an update carries forward

`memory_update` picks its row by `query`: the row's id, a clock fragment such as `00:11:22.123`, or a unique substring of its text. Omit it and the newest entry of that scope and type is the target. A query that matches nothing, or that matches several rows, writes nothing and says so — an ambiguous selector is never resolved by picking one.

A prose edit carries the previous row's ordinary tags, issue link, retrieval keywords, open/settled standing and repository forward to the new row, so updating a `global` row from one machine keeps it global for every other. Capture-only guidance provenance is stripped by the replacement: an ordinary edit cannot re-mint a `user-guided` tag or a contradiction verdict.

A full timestamp by itself selects only that row ID. To update a memory that mentions a timestamp, include surrounding words in the query or use the citing memory's own ID.

Naming a row that an earlier update already superseded reports the duplicate when the live successor already holds exactly that content. When only the metadata you named differs, the update runs against the successor instead of dead-ending.

## Recovering from a partial update

Read the `PARTIAL` reply before retrying. If the replacement is on disk and the old row was retired, the correction was saved. A missing `write_promoted` entry can also mean the gate failed while retiring other conflicting rows. Check for stale values even when the named row was retired.

Use `memory_recall` with the same scope and type. Omit the search query to avoid grouping similar results and raise `limit` if needed. Check any other retirements listed in the reply, even if no replacement was written. `memory_evidence` can help trace events, but its history may be incomplete. Recall omits full IDs, retired rows and quarantined rows. To verify a row, check its `ts` and `superseded_by` in the [store](../STYLE.md#store) against the IDs in the reply.

If you cannot confirm that the original row is still active, stop and check which value is current. If the original is active and you still want the correction, retry with the original ID as `query`. This can finish the retirement. Omitting `query` can select the replacement instead.

To correct the text again, verify the current row and pass its exact ID or a unique substring of its text to `memory_update`. Use `memory_undo` only for file snapshot recovery. Merging can leave the correction active, and forcing a snapshot taken between the append and retirement can make both versions active. A restore can also affect unrelated rows in the same file.
