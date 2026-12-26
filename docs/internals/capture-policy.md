# When is another capture call worth it?

Proposal for [#595](https://github.com/abogartz/opencode-self-improvement/issues/595).
**Keep the defaults.** With one scripted OpenCode model, `captureDelta`
saved one call in each of three paired replays. Two pairs kept the same
memories. In the third, the first answer missed a fact. The default
cadence recovered it, while delta skipped the retry. The [session](../STYLE.md#session) ended
before [compaction](../STYLE.md#compaction) could give it another chance. We have no field estimate
of how often that happens.

## Scripted OpenCode results

Each row starts with a fresh [store](../STYLE.md#store) and one session. The OpenCode adapter
called the fake `generate.text` with an explicit `fixture/reader` model. The
fixture checks the [prompt](../STYLE.md#prompt), matches SDK calls to the [#802](https://github.com/abogartz/opencode-self-improvement/pull/802)
counters and reads back the exact auto-captured rows eligible for injection.
Retention here means those rows after cleanup per initiated call. It says
nothing about later recall, correctness or survival through consolidation.

| Replay | Turn-end calls | Cadence calls | Compaction calls | Retained / calls | Estimated [tokens](../STYLE.md#token) |
| --- | ---: | ---: | ---: | ---: | ---: |
| repeat | 1 | 1 | 1 | 1 / 3 | 3,639 |
| delta | 1 | 0 | 1 | 1 / 2 | 2,414 |
| extra | 1 | 1 | 1 | 2 / 3 | 3,688 |
| delta-extra | 1 | 0 | 1 | 2 / 2 | 2,463 |
| delta-miss | 1 | 0 | 1 | 1 / 2 | 2,347 |
| miss-no-compact | 1 | 1 | 0 | 1 / 2 | 2,347 |
| delta-miss-no-compact | 1 | 0 | 0 | 0 / 1 | 1,158 |

The 15 calls in the table all completed and left eight eligible rows across seven stores.
Each session supplied the same archive message A at two successive turn
ends and five increasing cumulative usage snapshots. The five-minute
per-trigger cooldown discarded the second turn end each time. Cadence
fired on each fifth fresh snapshot. Delta found an empty window in four
runs and skipped generation. The other three re-read A. Two generated
duplicates. In `miss-no-compact` the initial answer was `[]` and the
cadence call recovered A. The same empty answer advanced the delta
cursor, so `delta-miss-no-compact` ended without A.

All five compaction reviews contained A, even with delta enabled. A
pre-compaction transcript of at least 200 characters bypasses the ordinary
delta slice. Compaction has its own cooldown. The transcript overlapped
even when the prompt changed to include known memories. The host's own
summary is separate from this review.

Turn-end added four rows, cadence one and compaction three. Compaction found a new
rate-limit fact B in each `extra` payload and recovered A in `delta-miss`,
where the first scripted answer was `[]`. Suppressing every repeat would
lose that recovery. The script deliberately controls misses and recoveries.

## What these counts cost

Count each [harness](../STYLE.md#harness) and attempt ID once at SDK dispatch. Counting
`auto_capture_start` can overstate calls when adapter preflight fails.
Completion can precede a failed parse or write.

**Request overhead is unavailable.** Compute
`100 × plugin SDK calls / host-only SDK calls` only with a positive, independently metered denominator
and reconciled plugin count for the same harness and window. Store totals
need complete coverage of every active harness. Turns, usage snapshots and
HTTP retries cannot supply that denominator. Only the bounded OpenCode
route was exercised. Session generation can inherit a different live model
and more context. Uninstrumented adapters and lost receipts leave gaps.

The table sums `ceil((prompt_chars + text_chars) / 4)` per answer. In the repeat and extra pairs, skipping
one cadence call saved 4,773 prompt and 124 answer characters, about 1,225
tokens. Two runs gave the same counts and estimates. Dispatch to terminal
receipt took 0–1 ms across those replays at millisecond resolution,
excluding preparation and writes. This measures the stub.
There were no provider usage, reasoning, cache, billing or hardware readings.
Hidden retries and reasoning can consume quota or money, and local inference
can occupy a shared accelerator and delay foreground work. Compare actual
usage, queue time, generation and end-to-end latency separately by model.

## Shutdown evidence

Two additional tests park one turn-end call each with the same viable A.
In `join`, cleanup remained pending through the next tick with generation
parked. Releasing the answer during cleanup retained 1/1.
In `timeout`, withholding it past a deliberately short 1,000 ms request
deadline retained 0/1, with one timeout and no token estimate. The latter
is an induced deadline failure. Cancellation need not stop provider work.

**Ordinary shutdown loss remains unknown.** [Earlier evidence](auto-capture-evidence.md)
reports 12/12 scripted real-host runs reaching the write gate after a
historical fix and variable timer survival in exit probes. One historical store had
1,193 promotion events and 517 cost records, about 2.3 promotions per
cost record. This aggregate ratio predates #802. It measures gate
admissions and cannot establish lasting retention or usefulness per
dispatch. The report counts 93 sessions with completion receipts using
`capture_lag` and 107 across all six event types. The sample
cannot pair ordinary exits with known useful answers.
A dropped queued turn, explicit shutdown cancellation, timeout, empty
answer and missing terminal receipt are distinct. An unmatched dispatch
stays unknown. A disposal heartbeat alone cannot establish lost work.

## Proposed follow-up, subject to approval

- **Frequency.** Keep cadence at five, separate cooldowns and full
  pre-compaction review. Use delta only where fewer calls justify missing
  a second chance after an empty or incomplete answer. A completed
  pass advances the cursor even if it found only some of the facts.
  The replay tested an empty answer.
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
- **Dispatch.** Require an adapter that binds the authorized provider,
  model and input scope when sending a lightweight or failover request.
  Recheck permissions at that point. Skip and record why if the adapter
  cannot enforce them. OpenCode's `session.generate` can inherit the
  live session. The replay uses the bounded route, so it cannot verify
  model selection on that session route.
- **Failover and limits.** Default to none. If separately enabled, allow
  one distinct, explicitly authorized default or lightweight target on a
  transient provider failure only. Treat `rate_limited` as a refusal.
  Keep the refused model in backoff and skip failover for that attempt.
  Never bypass a pin, provider restriction, refusal backoff, cancellation
  or deadline. Count fallback attempts by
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
against SDK traces, actual model and permissions (including a session
model switch between selection and dispatch), usage deduplication,
overlapping triggers, replaced transcripts, refusal and budget exhaustion.
Compare retained gold facts and later recall alongside calls and resource
use. Test cooperative exit, finite grants, cancellation and forced kills
separately. For ordinary exits, pair host exit reasons with admitted passes,
terminal outcomes and durable rows. Report confirmed shutdown losses among
known useful opportunities, plus unclassified cases and coverage, per host.
Require reproducible savings without lost required facts before rollout.

## Reproduce

The fixture needs the counters from #802. From this repository with
`bun install --frozen-lockfile` complete, use Bash and Bun (measured on
Windows with Bun 1.4.4). The fetch below is only needed if the pinned
commit is missing. If the PR head moves, verify the pin before replay.
The script extracts #802 inside the repository so Bun can use the parent
`node_modules`. Both revisions use the same lockfile. The fixture runs with
production gate settings overriding the test preload. No live model or
existing store is needed. Output includes elapsed milliseconds in trigger order.

```bash
(
set -euo pipefail
pin=560df9167f24550142945be544fa1d8f0a10bbb4
git cat-file -e "$pin^{commit}" 2>/dev/null ||
  git fetch https://github.com/abogartz/opencode-self-improvement.git refs/pull/802/head
git cat-file -e "$pin^{commit}"
dir=$(mktemp -d ./poc595.XXXXXX)
trap 'rm -rf -- "$dir"' EXIT
git archive "$pin" | tar -x -C "$dir"
cp bench/fixtures/capture-policy.ts "$dir/test/capture/policy.test.ts"
(cd "$dir" && OPENCODE_MEMORY_SYMPTOM=on OPENCODE_MEMORY_ORDER=on \
  bun test ./test/capture/policy.test.ts --timeout=20000)
)
```
