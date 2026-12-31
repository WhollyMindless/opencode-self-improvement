# Development internals

What the local commands really run, what the smoke suite boots, and how the
published npm surface is decided. The commands themselves and the BDD-first
rule stay in the README.

## Local command to CI job

| Local command | Where it runs in CI | Gates a merge |
| --- | --- | --- |
| `bun run typecheck` | inside the job named `lint` | yes, under that name |
| `bun run lint` | `lint` | yes |
| `bun run test` and `bun run test:adapter-package` | `test` (Ubuntu) and `test-windows` (Windows) | both required |
| — | `coverage` | reports only — no threshold |
| `bun run test:e2e` | `smoke`, `smoke-stable`, `smoke-latest` | `smoke` only |
| `bun run test:bun-floor` | `bun-floor` | reports separately for now |

`tsc --noEmit` has no check of its own in CI — it runs inside `lint`, so a green `lint` silently implies a green typecheck.

Which event runs what: a pull request runs every job above — the `windows-latest` legs included; a push to `main` runs `lint`, `test` and `coverage` only, and `workflow_dispatch` is the same set as push. The Windows and smoke legs are held back from the push so that `main` re-runs stay cheap. The comment policy (`lint:comments`) runs only on pull requests: on a push there is no pull request and no base to compare added lines against, so the step is gated to `pull_request` rather than run against an empty diff.

`bun run lint` checks lint rules and TypeScript/TSX formatting, and CI calls the same command. Lint warnings stay advisory; formatting differences fail the check. Markdown commands, prose, JSON data and historical benchmark records are outside the formatter's scope.

The test scripts run files across at most four worker processes with Bun's file isolation. To reproduce an order-dependent failure the way it would appear in one shared process, run `bun test ./test/` or `bun test ./e2e/ --timeout 240000` directly.

## Local performance checks

Before opening a PR, run these checks if the change can affect any case below,
including shared code used by the tokenizer or secret redactor. Documentation-only
changes need no timing run.

From the repository root on an idle machine, initialize once on a clean,
known-good commit that includes the fixtures.

```sh
bun run test:performance --init --reason "Known-good reference before the change"
```

Switch to the candidate branch or worktree in the same clone, keep the same
Bun build and run the comparison.

```sh
bun run test:performance
```

The check prints the local JSON path under Git's common directory. Worktrees
share history. Host, CPU, platform, Bun build or fixture changes select another
file. Initialization refuses to overwrite one. A normal check only reads it.
If changing fixtures and plugin code together, commit the fixtures first
and initialize on that commit. An interrupted acceptance may leave a `.tmp`
beside the baseline. Confirm no other writer is running before removing it.
Synthetic stores and repositories are temporary. Workers ignore local
`OPENCODE_MEMORY_*` overrides and dotenv files. No model or network is needed.

| Case | Timed work | Minimum increase |
| --- | --- | --- |
| `write-limit` | Reject a million characters with evidence | 0.25 ms |
| `scanner-limit` | 300,000 pairs of path and call scans over the cap | 0.25 ms |
| `write` | Promote five calls against 300 sources, 5,000 dependency files and 20 notes | 2 ms |
| `rotation` | Record a repeated tool outcome across ledger rotation | 1 ms |
| `supersede` | Retire one row in a 30-day, 300-row store (#215) | 1 ms |
| `recall` | Run `memory_recall` over 300 rows, including store reads, with hit telemetry disabled | 0.25 ms |
| `relevance` | Select and render ten times from 300 loaded rows | 0.25 ms |

Each batch discards three warmups and takes 20 samples. The median drives the
decision. p95 shows tail latency. A 10% increase warns. More than 20% with
at least the listed increase must repeat in a fresh process to fail. For example,
a 0.5 ms write-limit reference needs a 0.25 ms increase (50%) to fail. A
smaller increase of at least 10% still warns. Workers stop after two minutes. A median
absolute deviation above both 25% and the floor, or medians differing by more
than both 20% of the smaller value and the floor, indicates noise.

- **0** means pass or warning. Inspect warnings before posting.
- **1** means a confirmed regression, a broken fixture, a failed growth check
  or a command error. Sustained system load can slow both timing batches.
  Rerun a timing failure on an idle machine and recheck the reference commit
  before attributing it to the change or accepting a slowdown.
  Tokenizer and redaction checks compare equal amounts
  of text at different lengths, including digit-free words (#503) and
  unmatched PEM markers (#290). Growth must stay below 4x.
- **2** means inconclusive. Check the baseline, close busy workloads and rerun.
  Compare the reference and candidate on the same machine before blaming a change.

### Before posting and during review

- [ ] Compare the candidate with the known-good reference. Rerun after any
  further changes to the measured code.
- [ ] In the PR, identify both commits, OS and Bun version. For affected cases,
  report the reference and candidate medians, change in milliseconds and
  percent, candidate p95 and verdict. Include growth ratios when relevant.
- [ ] Investigate warnings even on exit 0. Rerun inconclusive results and
  resolve unexplained regressions, fixture failures and growth failures before posting.
- [ ] Reviewers should check that the results cover the changed paths and that
  any intentional slowdown has a measured cost and a clear benefit. Keep the
  original comparison in the PR even after updating the local baseline.

If the cost is intentional, document the measured tradeoff in the PR and
record just that case on a clean commit. For example, after reviewing a write
slowdown, run `bun run test:performance --accept write --reason "Validate each reference before promotion"`.
Then run the full check again. Both recording commands require two consistent
batches, store the mean of their medians and the higher p95, and retain each
commit, date, reason and values locally. They cannot waive growth or fixture
failures. CI exercises the decision rules with fixed numbers. Wall-clock
thresholds stay out of `bun test` and the merge gate.

## Windows certificate tests

Run the tests with Git for Windows' `usr\bin` on PATH so the certificate
scripts can use `sh`, `env`, `grep`, `sleep` and `touch`. The symlink swapper
also needs `ln` and `rm`. For a default installation, use this in the
current PowerShell window.

```powershell
$env:PATH = "C:\Program Files\Git\usr\bin;$env:PATH"
bun test ./test/recall/ --timeout=20000
```

Local tests report skips when the shell is unavailable or Windows refuses
native symlink creation. Portable identity checks still run. To exercise
the link cases, use a checkout and temporary directory on a machine that
allows native symlinks. GitHub Actions requires both a working shell and
native symlinks so the Windows job detects lost coverage.

## Host interface and reference harness

The [host contract](host-contract.md) specifies the ports, semantic obligations,
capabilities and shared project/global ownership rules. `src/runtime/` contains
the shared setup, lifecycle and capture policy; `test/simulator/` implements the
same interface with controlled failures and event ordering. Run
`bun run test:simulator` without installing another harness or using a model
service. These tests also run in the ordinary unit suite.

The production OpenCode adapter lives in `src/adapters/opencode/`, including
its terminal UI. Its plugin supplies the same host interface as the reference
implementation. Adapter conformance tests run the real engine with both hosts;
the package keeps its existing OpenCode entry points.

## Adapter ownership

The OpenCode adapter owns its implementation under `src/adapters/opencode/`.
Adapters share the memory engine and host contract, not another adapter's
implementation. The Pi-family adapters that once lived here were extracted to
their own repos on 2026-12-09:
[ocsi-pi](https://github.com/abogartz/ocsi-pi),
[ocsi-oh-my-pi](https://github.com/abogartz/ocsi-oh-my-pi) and
[ocsi-dsh](https://github.com/abogartz/ocsi-dsh).
`test/host/import-boundary.test.ts` checks relative imports and re-exports across
the boundaries that remain. The reference and production adapters still run the
same behavioral conformance assertions.

The external API is experimental: it uses exact version matching and may evolve
as host integration bugs are resolved; it does not yet promise compatibility
between independently released versions. Each published adapter repo documents
its own release flow.

## What the smoke suite boots

The smoke jobs run the same suite and print the exact OpenCode CLI version.
Three legs, three check names: `smoke` gates the compatibility baseline pin,
OpenCode 2.0.26. The informational `smoke-stable` job tests the stable pin,
OpenCode 2.4.1 — update that pin by PR. `smoke-latest` is informational and
resolves the newest published build at run time from the npm `latest`
dist-tag of `@opencode/cli-linux-x64`, so its build is whatever npm served
when the check ran. Builds between and beyond the pins are not individually
gated; a one-patch host drift lands on `smoke-latest` when it publishes.
Before retiring the baseline, document the new minimum supported host and
announce how long the existing coverage will remain.

`e2e/` boots the **real opencode CLI** against each candidate in a fully isolated instance (fresh config, fresh db, fresh memory store, empty `HOME`) driven by a scripted OpenAI-compatible fake model — no API keys. It covers loading from the source tree and from the packed npm artifact installed runtime-deps-only, plus BDD flows for remember, recall, exact and near duplicates, ungrounded claims, and forget. Needs `opencode` on `PATH` locally, or set `OPENCODE_BIN`. All three terminal smoke jobs run on Ubuntu. The required `test-windows` job runs unit and adapter-package tests.

On `smoke-latest`, the README test also installs the published package in a
fresh home and checks that OpenCode offers `memory_recall`. To run it locally,
use `bun test ./test/host/readme-install.test.ts` with the CLI available.
Without a CLI the test checks only the documented command and package name.

## The published surface is `package.json`

`exports` is the only import surface other code can reach (`.` → `index.ts`,
`./host` and `./status` → the public entry points, `./tui` → `tui.ts`).
`files` includes `src/` and lists each generated Node entry and shared chunk
under `dist/`. Keep `exports`, `prepack` and `files` in sync when changing that
layout. The generated files sit two levels below the package root so command
and version lookups relative to `import.meta.url` work in both runtimes.
Include any new runtime assets in `files` and run `bun run test:adapter-package`
to check both packers.
