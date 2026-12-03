# Experimental dsh adapter

This package includes a DeepSeek Harness (dsh) adapter at
`opencode-self-improvement/dsh`. It supplies fourteen memory tools, project/global
recall, system-context injection, background turn-end capture and scoped compaction
anchors through the public engine API. Its implementation lives in
`src/adapters/dsh/` and remains independently extractable.

**Experimental:** the tested complete profile is the SDK template, in native and
PTC executor modes. Interactive web profiles, existing-profile upgrades and
mixed-engine-version shared stores remain unvalidated. Tool-result memory pulls,
usage receipts, native memory slash commands and compaction-triggered extraction
are not implemented. Forced exit can lose unfinished capture.

## Pinned host

| Component | Tested baseline |
| --- | --- |
| dsh and SDK packages | `0.2.2-rc.5` |
| Cordis | `4.1.0` |
| Adapter API | exact `0.1.0` |
| Node | `>=24.9.0`; tested on `24.15.0` |
| Profile package manager | pnpm `11.28.5` |

The adapter checks its independently owned API expectation before host services,
configuration or storage. A matching API number is not a compatibility promise for
untested engine revisions. The engine and adapter install from the same package;
the tests exercise a fresh tarball of this checkout.

## Install this revision for evaluation

This addition is not in the existing `0.42.1` registry release. Until a release
includes it, pack this checkout and use the filename printed by npm:

```sh
bun install --frozen-lockfile
npm pack --ignore-scripts
```

With the pinned dsh CLI and pnpm on PATH, create an isolated evaluation profile
and install that tarball (replace the absolute path):

```sh
dsh --profile osi-eval --from-default-profile sdk --dump-config
dsh plugin --profile osi-eval add --ignore-scripts /absolute/path/to/opencode-self-improvement-0.42.1.tgz
dsh --profile osi-eval --dump-config
```

Initialize the profile only once. Verify that the config contains `id: osi-memory`
and `name: opencode-self-improvement/dsh`. The package's `dsh.bundle` metadata
applies this patch automatically. Its OpenCode entry point remains unchanged.
Configure a model/provider using dsh's normal settings and use an isolated
`OPENCODE_MEMORY_DIR` for evaluation. Auto-capture sends eligible conversation
text to that configured model. The SDK template is intended for SDK clients; an
interactive web template still needs separate validation.

Once a release includes this adapter, the same plugin command can take that exact
`opencode-self-improvement@<release>` version instead of a local tarball. No
separate adapter package or second engine installation is needed. Remove it with
`dsh plugin --profile osi-eval remove opencode-self-improvement`.

### Runtime and dependency choices

The host SDK dependencies are optional peers: the pinned dsh profile provides
them, while OpenCode/Pi installations need not install them. In contrast, `tsx`
and `dsh-zod` are mandatory runtime dependencies of the main package. Every
installer receives them and their transitive dependencies, including esbuild,
even when dsh is never used. Subpath exports do not scope dependency installation;
experimental status does not remove this cost. Bundling them makes the documented
single-package profile installation self-contained. They are loaded through the
dsh entry point, rather than added to the other adapters' execution paths.

Dsh loads JavaScript plugins, while the engine ships TypeScript. The `.mjs` entry
uses `tsx`'s scoped `tsImport` for the adapter and public engine entry, without
requiring a global loader or changing the existing adapters' entry points.

The projection uses Zod 4.6.6 via `dsh-zod`, matching the pinned SDK. Substituting
the engine's Zod 4.6.7 fails the native typecheck at the projection schema:
`ZodType.toJSONSchema` parameter types are incompatible. The alias preserves that
SDK boundary without downgrading the engine or casting away the mismatch; this
is a verified type constraint, not proof of a runtime failure with 4.6.7.

The adapter owns the launcher audit because shutdown behavior belongs to the
host. It verifies the release, entry path and four artifact hashes before enabling
capture. The five-second grant describes the host's whole-application ceiling;
the adapter adds no teardown timer. A new host pin requires re-auditing those
artifacts and rerunning the lifecycle/profile checks. An unknown release or
modified launcher that reaches adapter setup disables automatic capture with
status and evidence reporting; manual tools and recall remain available if the
host API is otherwise compatible. Dsh also consumes `engines.dsh` in its own
plugin compatibility preflight and can reject an incompatible release before
adapter setup. The field is host-enforced compatibility metadata, not just an
informal version note.

## Contributor checks

From the repository root, using the pinned Node version:

```sh
bun install --frozen-lockfile
npm run test:dsh
npm run test:dsh:profile
```

The native suite typechecks with Node declarations and exercises Cordis dispatch,
real agent loops, capture, compaction, projection and package installation. The
packed consumer runs outside the checkout under plain Node. An extracted adapter
also checks mismatched API versions and a real older engine without `/host`.
The profile suite installs the full CLI and packed main package through dsh's
pnpm-backed plugin manager into a fresh SDK profile. It checks native and PTC
capture, restart/recall, project isolation, shutdown cancellation and compaction
with scripted providers, no credentials or inference service. Only the CLI
installation is cached under the user's home directory.

These checks do not certify interactive profiles, arbitrary plugin combinations,
forced-exit persistence or upgrades from a separately installed adapter. Remove
the previous adapter before activating this one; running both registers duplicate
tools. Preserve the memory store and use a separate evaluation store first.

### Capture configuration and exit behavior

The adapter row accepts the engine's options under `config.options`. For example:

```yaml
- id: osi-memory
  name: 'opencode-self-improvement/dsh'
  config:
    options:
      autoCapture: true
      captureModel: 'your-configured-provider/your-model'
      captureRequestTimeoutMs: 60000
```

Use a provider/model already configured in dsh; authentication stays with dsh.
Omit `captureModel` to use the model recorded for the captured turn. Set
`autoCapture: false` to disable extraction while keeping manual tools and recall.
Each admitted extraction adds a separate, tool-free inference request. The engine
owns cooldowns, request deadlines and capture-cost evidence; the adapter does not
add a retry policy or switch models on its own.

Delegated subagent sessions do not trigger automatic capture or contribute their
model-authored task prompts as user guidance. Manual memory tools remain available.

### Project ownership

Memory belongs to the session's **original project directory**, recorded in dsh's
session header. The `working_directory` tool changes where host tools execute; it
does not move that session's memory ownership. Recall, writes, reference validation,
capture and compaction anchors remain scoped to the original project. Start a new
session in the other repository before using project memory there. A session with
no original directory cannot write project memory.

### Capture status

Call the native **`memory_status`** tool to check this running adapter's capture
availability. Its first line distinguishes enabled eligibility, explicitly disabled
configuration, and an unverified launcher, including the corrective action. This
is current adapter state, not a claim that an eligible capture produced a memory.
An unverified launcher also emits an `auto_capture_disabled` evidence receipt
before engine setup, so a later setup failure does not skip reporting. Receipt
persistence is best-effort if the store itself is unwritable; the fixed startup
warning remains available. No transcript, memory content, credentials or raw
provider errors are included in that diagnostic.

For a slow local model, increase `captureRequestTimeoutMs` and the dsh provider's
request/stream-idle budgets as appropriate. The live evaluation used a 30-minute
request budget and a 10-minute idle budget. Provider inference time is distinct
from adapter processing and from the host's shutdown allowance.

Capture starts from a committed, successfully completed `turn/end`, not the
non-final `agent/turn-stopping` callback. It runs in the background and snapshots
public conversation text and session ownership at that boundary. Thinking, tool
results, synthetic summaries and injected instructions are excluded from that
transcript. Compaction does not renumber its capture cursor.

### Compaction

When the native compaction service is present at activation, the adapter supplies
the engine's repository-scoped durable-memory anchor to requests tagged
`compaction`. It appends a final instruction after dsh's replayed conversation and
summary directive; it leaves the cached prefix, model selection, credentials,
request cancellation and native checkpoint framing with dsh. This applies to the
pinned basic backend's manual `/compact` and automatic summary path. Custom
backends that bypass the native LLM request seam are not covered.

Only a successful native `compaction/end` completes engine bookkeeping. Failure
does not invalidate the memory context epoch; the next attempt obtains anchors
again. The next context assembly waits for successful completion bookkeeping.
Anchors add no inference request. Compaction-triggered extraction (`captureOnCompact`)
is not wired in this adapter; regular background turn-end capture continues.

### Shutdown

The pinned CLI allows at most five seconds for **all** application cleanup and
can exit immediately on a repeated interrupt. Shutdown stops admission, cancels
unfinished inference, reports skipped queued work, and joins admitted local
writes. There is no added cleanup timer. A provider may ignore cancellation and
continue remote work or billing; its late answer cannot be saved. Forced exit can
bypass cleanup. In particular, an immediate-exit or single-shot session cannot
rely on a final automatic capture. Use an awaited manual memory write when that
guarantee is needed.

There is **no guaranteed local-write duration** within the host's five-second
whole-application limit. Once the adapter receives shutdown it rejects an
unfinished provider response, even if that response later arrives at 4.9 seconds.
An answer already accepted by the engine is different: its admitted write is
joined until it finishes, but filesystem contention, slow storage or other
plugins can consume the host's remaining time. Forced exit can still interrupt
it. Tests pause a real post-answer filesystem publication and verify that disposal
waits and the memory is readable afterward; they do not certify a 100 ms write
budget or persistence under forced termination. No adapter teardown timer is added.

Lifetime verification checks the exact published CLI artifacts against the audited
release and requires the standard CLI entry point. Custom SDK launchers and new
dsh releases are deliberately unverified until supported. This is a pinned-source
audit, not a probe of every plugin in a running profile; a plugin that calls
`process.exit()` can still bypass cleanup. The full-profile regression boots the
published CLI and exercises cancellation during exit in native and PTC mode;
it does not certify every plugin combination or forced termination.
