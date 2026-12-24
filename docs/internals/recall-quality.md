# Recall quality: what the keyword matcher gives up

A keyword matcher finds a memory when the words overlap. That is its whole
trick, and its whole weakness: "how we deploy" and "ship to staging" are the
same fact with no word in common. This file is what that costs, measured, and
what you can do about it at write time.

The headline table, full methodology and all store sizes live in
`bench/recall-results.md`. Run `bun run bench:recall` to refresh it. CI reruns
the benchmark and checks that the committed report matches. Each store size
scores only queries whose expected memory is present. The 50-row store covers
101 queries. Both larger stores cover all 111.

## Write-time keywords are the answer to paraphrase

`memory_remember` asks each row for 3–5 `kw` aliases: other names for the same
thing, other verb forms, the literal command. The index stores these aliases
alongside each memory. The prompt includes only the matching memories.

In the 200-row store, adding authored keywords raised first-place recall
from 0% to 26% for strict paraphrases (zero shared words) and from 26% to
58% for near matches (one shared word).

Across all 111 queries in the 200-row store, the matcher with authored
keywords scored 65% at rank one and 66% in the top three. Giving each row
another row's aliases reduced those figures to 32% and 38%. This benchmark
supplies the keywords directly and does not measure how well auto-capture
generates them.

## Abstaining is a feature

In the 200-row store the matcher without aliases returned a wrong first
result on 6% of queries. With aliases, that rate rose to 7% while the number
of queries returning nothing fell from 48 to 31 out of 111. You can still
request missed memories with `memory_recall`.

### Explicit exact-keyword lookup

See the [transport lookup benchmark](https://github.com/abogartz/opencode-self-improvement/blob/main/bench/transport-lookup-results.md) for explicit recall and automatic injection on the same queries.

## Why the default window is 5 rows

A live audit joined 1,090 recall events to their session transcripts. A
returned row at rank 1 shows up in a later tool call at 3.4x the rate of a
random store row, ranks 2–3 at 2.4x, and ranks 11–20 at 1.16x — noise against a
0.129 null. The old default returned 17.7 rows per call, so most of the window
was context nobody read.

The corrected historical evaluation in [#416](https://github.com/abogartz/opencode-self-improvement/pull/416)
used 404 recorded queries with adjudicated full-text relevance labels. At limit
20, 231 queries returned an answer; at limit 5, 216 did: 15 lost answers and none
gained. The smaller window returned 69% fewer rows and 74% fewer non-answering
rows. These are row counts, not character or token savings. In the held-out
227-query subset, answer-containing windows fell from 131 to 125.

The earlier precision headline was withdrawn because shrinking the denominator
hid this loss of answers. The default trades context size against recall; pass
`limit` for a wider sweep. These measurements describe the window-size change
alone, not the current combination of filtering and deduplication, which needs
its own evaluation.

## Caveats on the eval

The keyword-matcher benchmark above uses a synthetic dataset — 55 memories and 111 queries about a fictional
project — its class mix is deliberately adversarial, and scoring is
single-gold. Read the numbers as a comparison between matchers on one fixed
set, not as a prediction about your repository.
