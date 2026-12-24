# When is another capture call worth it?

Proposal for [#595](https://github.com/abogartz/opencode-self-improvement/issues/595).
**Keep the defaults.** In two paired replays, opting into `captureDelta` saved
one of three calls each time with the same final memories. Compaction still
read the original material. That second look sometimes mattered in the script.
We have no estimate of how often it matters in use.

## Scripted OpenCode results

Each row starts with a fresh store and one session. The OpenCode adapter
called the fake `generate.text` with an explicit `fixture/reader` model. The
fixture checks the prompt, matches SDK calls to the [#802](https://github.com/abogartz/opencode-self-improvement/pull/802)
counters and reads back the exact auto-captured rows eligible for injection.
Retention here means those rows after cleanup per initiated call. It says
nothing about later recall, correctness or survival through consolidation.

| Replay | Turn-end | Cadence | Compaction | Retained / calls | Estimated tokens |
| --- | ---: | ---: | ---: | ---: | ---: |
| repeat | 1 | 1 | 1 | 1 / 3 | 3,639 |
| delta | 1 | 0 | 1 | 1 / 2 | 2,414 |
| extra | 1 | 1 | 1 | 2 / 3 | 3,688 |
| delta-extra | 1 | 0 | 1 | 2 / 2 | 2,463 |
| delta-miss | 1 | 0 | 1 | 1 / 2 | 2,347 |

All 12 calls completed and left seven eligible rows across five stores.
Each session supplied the same archive message A at two successive turn
ends, five increasing cumulative usage snapshots, then one pre-compaction
payload. The five-minute per-trigger cooldown
discarded the second turn end in all five sessions. Cadence fired on each
fifth fresh snapshot. Delta left an empty window in three runs, so those
passes skipped before generation. The other two re-read A and added no rows.

All five compaction reviews contained A, even with delta enabled. A
pre-compaction transcript of at least 200 characters bypasses the ordinary
delta slice. Compaction has its own cooldown. The transcript overlapped
even when the prompt changed to include known memories. The host's own
summary is separate from this review.

Turn-end added four rows. Compaction added three. It picked up a new
rate-limit fact B in each `extra` payload and recovered A in `delta-miss`,
where the first scripted answer was `[]`. Suppressing every repeat would
lose that recovery. The script deliberately controls misses and recoveries.

## What these counts cost

Count each harness and attempt ID once at SDK dispatch. Counting
`auto_capture_start` can overstate calls when adapter preflight fails.
Completion can precede a failed parse or write.

**Request overhead is unavailable.** Compute
`100 × plugin SDK calls / host-only SDK calls` only with a positive, independently metered denominator
and reconciled plugin count for the same harness and window. Store totals
need complete coverage of every active harness. Turns, usage snapshots and
HTTP retries cannot supply that denominator. Only the bounded OpenCode
route was exercised. Session generation can inherit a different live model
and more context. Uninstrumented adapters and lost receipts leave gaps.

The table sums `ceil((prompt_chars + text_chars) / 4)` per answer. Removing
one cadence call saved 4,773 prompt and 124 answer characters, about 1,225
tokens. Two runs gave the same counts and estimates. Dispatch to terminal
receipt took 0–2 ms across those replays at millisecond resolution,
excluding preparation and writes. This measures the stub.
There were no provider usage, reasoning, cache, billing or hardware readings.
Hidden retries and reasoning can consume quota or money, and local inference
can occupy a shared accelerator and delay foreground work. Compare actual
usage, queue time, generation and end-to-end latency separately by model.

## Shutdown evidence

Two additional tests park one turn-end call each with the same viable A.
In `join`, releasing the answer during cooperative cleanup retained 1/1.
In `timeout`, withholding it past a deliberately short 1,000 ms request
deadline retained 0/1, with one timeout and no token estimate. The latter
is an induced deadline failure. Cancellation need not stop provider work.

**Ordinary shutdown loss remains unknown.** [Earlier evidence](auto-capture-evidence.md)
reports 12/12 scripted real-host runs reaching the write gate after a
historical fix and variable timer survival in exit probes. The live sample has
517 cost records across 93 sessions but no matched population of ordinary
exits with known useful answers. None measures a current field loss rate.
A dropped queued turn, explicit shutdown cancellation, timeout, empty
answer and missing terminal receipt are distinct. An unmatched dispatch
stays unknown. A disposal heartbeat alone cannot establish lost work.

## Proposed follow-up, subject to approval

- **Frequency.** Keep cadence at five, separate cooldowns and full
  pre-compaction review. Try existing delta mode for repeated material.
  Test sharing one in-flight review across triggers for the same
  session, binding, model and evidence window before adding cooldown knobs.
  Reconsider failed reviews, changed or replaced transcripts and new tool
  evidence. Preserve the last chance to mine before compaction.
- **Primary.** Keep explicit `captureModel` authoritative. Absent a pin,
  retain session then host default unless the user opts into lightweight
  selection. In that mode choose the first configured, compatible and
  permitted entry in the user's ranked list. Without a list apply the same
  checks to a host-designated lightweight model. Skip with a reason if
  unavailable. Never probe an expensive model first or infer cost from names.
- **Failover and limits.** Default to none. If separately enabled, allow
  one distinct, explicitly authorized default or lightweight target on a
  transient provider failure only. Never bypass a pin, provider restriction,
  refusal backoff, cancellation or deadline. Count fallback attempts by
  their own model and outcome. Charge each dispatch against one shared
  session request cap and the original deadline. Reserve token budget before
  dispatch and reconcile trusted usage. Label estimates advisory and decline
  a hard token cap when the host cannot bound consumption.
- **Lifetime.** Follow the [host contract](host-contract.md). Check verified
  finite grants before admission. Keep the request-owned timeout (60 seconds
  by default) and reject late answers. On cooperative cleanup stop admission
  and await admitted passes, including local writes, without a teardown
  timer. Turn-end already waits for the turn.
  Defer further only on a guaranteed later event with retained transcript.
  Forced exit offers no delivery guarantee. Journaling or a service needs
  separate evidence and approval.

Before changing defaults, replay paired workloads on pinned OpenCode, Pi,
oh-my-pi and dsh adapters with their native hooks. Verify dispatch coverage
against SDK traces, actual model and permissions, usage deduplication,
overlapping triggers, replaced transcripts, refusal and budget exhaustion.
Compare retained gold facts and later recall alongside calls and resource
use. Test cooperative exit, finite grants, cancellation and forced kills
separately. For ordinary exits, pair host exit reasons with admitted passes,
terminal outcomes and durable rows. Report confirmed shutdown losses among
known useful opportunities, plus unclassified cases and coverage, per host.
Require reproducible savings without lost required facts before rollout.

## Reproduce

From this repository with `bun install --frozen-lockfile` complete and the #802 commit
available locally, use Bash and Bun (measured on Windows with Bun 1.4.4).
The ignored archive uses the same lockfile. The fixture runs alone with
production gate settings overriding the test preload. No live model or
existing store is needed. Output includes elapsed milliseconds in trigger order.

```bash
set -euo pipefail
pin=560df9167f24550142945be544fa1d8f0a10bbb4
dir=$(mktemp -d ./poc595.XXXXXX)
git archive "$pin" | tar -x -C "$dir"
cp bench/fixtures/capture-policy.ts "$dir/test/capture/policy.test.ts"
(cd "$dir" && OPENCODE_MEMORY_SYMPTOM=on OPENCODE_MEMORY_ORDER=on \
  bun test ./test/capture/policy.test.ts --timeout=20000)
```
