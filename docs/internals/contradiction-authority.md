# Contradiction authority: the code check and its limits

You say the retry limit has to be `5`; the code says `3`. Before the plugin
takes sides it has to be sure it is reading a real declaration, so the check is
deliberately narrow — and what it refuses to decide is the more useful half of
this document.

## Who is the authority

Capture records the kind of statement, and the verdict follows the class:

| Captured statement | Class | Verdict on a detected conflict |
| --- | --- | --- |
| User states an uncontested requirement for a declared constant | `spec` | Change the constant to the stated requirement. |
| Active, visible requirements for that constant differ | `spec` | Ask the user which value applies before recommending or making a change. |
| User describes how working code behaves | `behavior` | Code is the authority; keep the constant and raise the mismatch with the user. |
| Authority is unclear | Omit `klass` | Keep plain guidance and its staleness caveat; emit no CONFLICT verdict. |

For a unique declaration within the scan below, the check considers all
active specifications visible to the [session](../STYLE.md#session) before
ranking. A new requirement can invalidate an earlier instruction even if the
new row stays out of the [prompt](../STYLE.md#prompt). Injection, open threads,
[compaction](../STYLE.md#compaction), recall and contextual pull replace
disputed prose and quotes with a clarification request. The stored
memories stay intact, so the question can recur until the conflict is resolved.
Retire the obsolete row after confirming the requirement. Editing prose
or keywords clears the edited row's classification. While that replacement
is visible, the check follows its update history to keep an older competing
specification from directing a code change. History can prompt a question.
It cannot authorize an edit or supply a quote. After confirming the requirement,
align the code with it or retire the obsolete row or its replacement. This
also applies to edits in the viewer. The check applies when rendering memory. A tool
result already handed to the host remains part of its history.

For numeric constants, `0.5` and `50%` agree. String versions like `"1.1"` and
`"1.10"` remain distinct. A missing claim or an unexplained unit difference
like `50` versus `50 minutes` also warrants a question when specs compete.

## Evidence for a captured requirement

For a new specification, capture checks the symbol and value against a
direct statement in the user's turns. A saved quote must also support the
claim. Assistant output, fenced blocks and Markdown block quotes do not
supply evidence. A plain declaration pasted as user text can still look
like a requirement.
For example, “Set TAX_RATE to 8.25%” can support `0.0825`. “Fix the failing
tax test” cannot. The last direct declaration of the same name takes
precedence. Indirect wording, extra qualifiers and ambiguous corrections
can lose guidance priority. If the model supplies an incomplete classification,
a full user statement stored verbatim can keep its tag without a code verdict. The ordinary capture checks
still apply to the prose.
This check does not reclassify existing rows.

## Numbers in guided captures

Before giving a row priority in future sessions, capture checks that the
numbers in the prose and claim occur in user turns and in the retained
quote, if any. This applies to specifications, behavior reports and
unclassified guidance, even when the comparison fields are missing.
For example, a quote saying `83` cannot support a proposed `47`. An explicit
percentage can match its decimal equivalent. A missing value removes the
priority, quote and comparison fields. With `captureGuidedRules` enabled,
a rewrite that fails the numeric or specification check leaves the
original rule available for verbatim capture. Separate user turns cannot
supply digits of a single number. Within one message, whitespace is
normalized, so a line break before three digits can still look like a
thousands separator.

This checks numeric evidence only. A matching number could refer to
another setting or use different units. Even a correct claim loses priority
if the model adds an old value the user never mentioned, as in a rewrite
of `LABEL must be 47` to `LABEL must be 47, not 83`. An extra line number or a
changed spelling like `v1.4.4` to `1.4.4` can cost a row its priority. The
ordinary code check can then refuse the row if it contradicts the tree.
Matching a number alone cannot establish a specification. The authority
rules above still determine conflict verdicts. Existing rows are unchanged.

## What the check will read

One thing: a unique top-level `const` with a literal value. Comments, string
examples, local declarations and computed expressions cannot establish an
authority verdict. The scan is bounded to 300 source files, 256 KiB per file
and depth 3, preferring `src/`, and it does not follow source links or resolve
imports.

Anything it cannot settle — an ambiguous declaration, unreadable or invalid
source, an exhausted budget, a lone claim outside its reach — keeps the plain
guidance and its staleness caveat and emits no verdict. The JavaScript/TypeScript
parser loads only when a row needs a code check; an explicit opt-out never
loads it. Use attribution keeps the stored row's identity and prose while
coverage counts only references present in the delivered text.

## The residual, accepted

A user-stated **wrong spec** still classifies as `spec`, and its verdict
follows that stated requirement even if it breaks the current tests. The plugin
does not infer a hidden test suite's authority and does not silently override
the user's requirement. Asking an oracle or inventing an extra authority class
is outside this contract.

Classification can also simply be wrong: a code comparison verifies a value
mismatch, not the user's intent.

Per the [maintainer's rollout decision](https://github.com/abogartz/opencode-self-improvement/pull/363#pullrequestreview-5819556342), the default is ON for full benchmarking after merge and can be revisited. The seat-model and merged-main confidence runs in #350–#352 remain outstanding; enabling the feature is not a claim that those benchmarks passed.
