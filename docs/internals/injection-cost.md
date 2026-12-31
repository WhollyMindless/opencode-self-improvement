# Injection epochs and their measured cost

Prompt caching turns a boring question into an expensive one: how often do the
bytes in front of the model actually change? The plugin's answer is to freeze
the memory section and re-render only when the frozen bytes would genuinely
differ — the same reason you cache an HTTP response by its body rather than by
how many times the database was touched.

Every figure here is bytes on a synthetic workload: not tokens, not a bill.
The epoch mechanism, the deterministic byte workload behind the injection
claim, and a provider audit reported by its author.

After compaction, a tool loop can request context several times before the
next user prompt. The first such request selects a fresh set of open threads.
Later requests keep that set and its convergence summary through additions
and verified updates by the same session, including settling a thread.
Each delivery still checks visibility, edits, removals and certificates.
Withdrawing a thread does not reveal unrelated additions by another session.
The next prompt selects from the live store and starts a new epoch. No
pre-compaction relevance block or session fact carries over, even if a
pending refresh finishes after compaction.

- **Section-frozen injection.** The whole memory section — standing digest, open-thread frontier, relevance block — is computed once per epoch and delivered byte-identically until something the model actually needs changes. The epoch's authority is the **rendered bytes**, not the store fingerprint: a promoted row that changes nothing visible costs no cache bust.
- **Writes already in the conversation can keep the prefix stable.** The plugin checks whether the frozen bytes still render after removing the session's own additions. For a successful `memory_update` by the same session, it can also restore the predecessor in that comparison. This applies when the predecessor was in the relevance block and the update leaves the frontier and riding set in place. A new session sees the corrected store. A blocklist entry, redaction, or intervening edit invalidates the update evidence, and prompt changes can still select different rows. Save a memory with the `no-cache-freeze` tag to have its corrections refresh the prefix immediately.
- **Foreign writes are pulled, not pushed.** The injected block is this session's own view. A row written by another session — a subagent, a sibling worker, the main thread — is not pushed into the prefix; it reaches a session through `memory_recall`, which reads the live store. Moving the prefix for another session's write would re-bill the cache to show a fact the session neither produced nor was isolated to see, and with several subagents on one repo that is a constant stream of busts. Edits to a row already in the block — retirement, redaction, blocklisting — still move the prefix, so a correction is never silently frozen; only post-freeze foreign *additions* are held out. Pinned by `test/inject/cache-stable-block.test.ts` and `test/inject/epoch.test.ts`.
- **Two-concept threshold.** A free-text prompt must share at least two distinct concepts with a memory for it to be injected; keyword-length queries (one or two words) need only one. Silence on single-word coincidences is deliberate; an explicit `memory_recall` search can admit a complete authored keyword unique among its visible candidates.
- **Identifiers split.** `getUserAccount`, `get_user_account`, `get-user-account` and `get.user.account` are one concept to the matcher rather than four, and a memory citing `src/recall/score.ts` answers a session that typed the path ([#409](https://github.com/abogartz/opencode-self-improvement/issues/409)). Measured on the published eval: aggregate recall unchanged, wrong-memory-first at the top falls 6% → 5%. Replayed over 1,091 logged recall queries through this scorer against the live store: 92.3% of top-5 sets are identical and 97.5% keep their top row.
- **User-stated guidance rides ahead of relevance.** A row auto-capture tagged `user-guided` — something you said outright, like "the correct sales tax rate is 8.25%" — rides the block ahead of the lexical picks: newest-first, at most three, and `injectBudget` still bounds the whole block (`test/inject/hint-channel.test.ts`). The channel exists because ranking cannot bridge vocabulary: a prompt about "the injected bug" shares no word with a row stating a tax rate, and the shipped matcher scored it zero ([#334](https://github.com/abogartz/opencode-self-improvement/issues/334)). `memory_recall` and the contextual pull stay query-driven — the channel changes only what rides the prompt. Because always-riding priority is a poisoning amplifier, the tag is minted by auto-capture alone: `memory_remember`, `memory_update` replacements and JSONL imports strip it, along with the contradiction fields ([#342](https://github.com/abogartz/opencode-self-improvement/issues/342), `test/gate/guidance-provenance.test.ts`).
- **A new topic can reveal another memory.** After an unrelated save or automatic capture, the engine still checks the next prompt against eligible memories. Hosts such as Pi and Oh My Pi deliver relevance in the system prompt. After additions alone, these hosts keep the previous selection unless the new prompt brings in a row outside it. Corrections and retirements can force a refresh, even on a later prompt. Hosts that deliver relevance in a user message can send the current selection on each turn. Canonical ordering keeps the same set stable across ranking changes ([#388](https://github.com/abogartz/opencode-self-improvement/issues/388), `test/inject/epoch.test.ts`).
- **Hard budgets.** Relevance block and each pull are capped at `injectBudget` characters, the frontier at `frontierBudget`, trimmed at whole-memory boundaries.
- **The pull is the un-cached channel.** The relevance block rides the frozen system prefix, so extra bytes there cost a cache bust; the contextual pull rides the tool result instead, which is free of the cache but also free of its discipline. That asymmetry is why its scope is measured per arm — `bench/runners/pull-precision.ts`, table and reasoning in [docs/reference/options.md](../reference/options.md) — and why widening it is a precision decision rather than a coverage one.
- **Nothing volatile on the cached prefix.** The standing digest carries no row count and no latest timestamp. Both used to ride the very front of the system prompt, so every saved memory rewrote the prefix and made the next request re-bill the whole conversation; the exact numbers now live where they are free — the footer badge, `/memory`, `memory_status`, the viewer.
- **Evidence is never injected**, and the standing system digest is two lines.
- **Measured, not claimed.** The plugin reads each turn's `tokens.cache` accounting and displays the actual hit rate next to the badge. The same receipts now carry what the session generated — `output` and `reasoning`, shown split, because on a reasoning-heavy seat the completion side is where the cost actually goes. A host that reports neither shows nothing, never a zero.
- **Auto-capture bills separately, and it is an estimate.** Capture is its own model call made after the turn, so it appears in no session's usage: read from session numbers, the plugin's own cost is exactly zero. That reading is the misleading one — auto-capture is on by default, so the call happens on installs that never set an option. The host exposes no receipt for it — `ctx.generate` has one member, `text`, resolving to `{ text }` with no `usage` — so `memory_status` reports chars/4 with `receipt=none` and the words "estimate, no provider receipt" on the line. Quote that number as an estimate or not at all. A pass disposed during teardown is not billed: its store is already gone, so the count undercounts by one call there.

**Bench** — deterministic workload (50 memories, 20 prompts, 3 mid-session store writes made *by the measured session*) through the plugin's real injection code. Every column is measured on the full memory section — the bytes a request actually sends — because prompt caching is a property of those bytes:

| Policy | Recomputes | Epochs whose bytes moved | Injected chars (20 turns) | Avg/turn | Worst section |
| --- | ---: | ---: | ---: | ---: | ---: |
| A — recompute per prompt, uncapped (naive) | 20 | 19 | 60996 | 3049.8 | 3404 |
| B — block frozen on store fingerprint, digest rebuilt per turn | 4 | 3 | 55478 | 2773.9 | 2867 |
| C — section frozen on rendered bytes | 4 | 3 | 55258 | 2762.9 | 2856 |
| D — C + riding bytes (shipped) | 1 | 0 | 53500 | 2675.0 | 2675 |

The invalidation counter counts **byte-moving recomputes**: epochs whose memory-section bytes differ from the previous epoch. It is not a provider cache-miss or re-prefill count, and no status surface claims it is. All three synthetic writes change B and C's bytes; D records no change for these self-writes. Corrections and removals can still move D's bytes, but a write by another session cannot — it is pulled, not pushed — as pinned by `test/inject/epoch.test.ts`. The workload re-scores only when the store fingerprint moves, so its 20 prompts never re-rank one shared set — D's `0` is not evidence about the same-set re-ranking above. D also injects 12.3% fewer **characters** than the naive policy, measured over the whole section — bytes on a deterministic workload, not tokens and not a provider bill. Reproduce this deterministic byte workload:

```sh
bun run bench
```

**Author-reported provider audit**, not a new measurement here, and **input tokens only** (on that provider `input` is the uncached remainder, so this is not a total and not a saving): [#346's six-turn local-seat audit](https://github.com/abogartz/opencode-self-improvement/issues/346#issuecomment-6714172764) compared `ee769ef` with frozen `29268ef`. The changed build used 2,065 additional input tokens over six turns (~344/turn), with one 3,257-input-token spike, and 94.4% cache share versus 97.5%. The block rode late in the system prompt, after a stable prefix; a byte-moving epoch did not re-bill the whole conversation. This run included two guided rows, so it does not isolate prompt rescoring from the hint channel or establish a bound for every provider. The status counter remains a byte-change count; provider receipts report actual cache reuse separately.
