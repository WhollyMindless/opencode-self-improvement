# External adapter API

`opencode-self-improvement/host` exports the shared `setupMemory` function and
the host contracts needed by an adapter in another package. Import this subpath,
not the default OpenCode plugin entry point or private `src/` paths. Loading the
host entry point does not register a production adapter or require its SDK.

This is an experimental public API, available in this source revision but not
in earlier npm releases. It is versioned with `opencode-self-improvement`; there
is no separate SDK package or independently versioned protocol. Pin the exact
engine release tested by your adapter and rerun its tests before upgrading.
Compatibility across engine releases is not yet promised.

## Install the engine in an adapter package

Keep the adapter in its own repository and declare the engine in its runtime
`dependencies`. Package managers install that dependency when a user installs
the adapter. The host's own plugin loader must also register/enable the adapter;
downloading a dependency alone does not activate a plugin.

Until an engine release containing this export is published, test the actual
package artifact. In the engine checkout:

```sh
bun install --frozen-lockfile
bun pm pack --filename /absolute/path/memory.tgz
```

Then, from the separate adapter package:

```sh
bun add --exact /absolute/path/memory.tgz
```

That tarball path is a local development dependency, not a distributable release
specification. Before publishing the adapter, replace it with an exact published
engine version containing this API. Do not publish a checkout link or copy of
the engine. The adapter's repository and the engine's repository can be separate;
their installed packages connect through the dependency and public export.

The engine still requires Bun (including `bun:sqlite`), local filesystem access
and git. A Node-only host needs an explicitly designed Bun process bridge; this
export does not provide one. The host supplies its own SDK and model access.

## Setup and types

An adapter's native entry point constructs a `MemoryHost` and calls setup:

```ts
import {
  setupMemory,
  type MemoryHost,
  type MemoryRuntime,
} from "opencode-self-improvement/host";

export function attachMemory(
  host: MemoryHost,
  projectDirectory: string,
): Promise<MemoryRuntime> {
  return setupMemory(host, { directory: projectDirectory });
}
```

`directory` is the project/verification directory, not the memory store. Set
`OPENCODE_MEMORY_DIR` before loading the engine to select the store shared with
other harnesses. Store configuration is process-wide. The setup `options` field
accepts the shared [configuration options](options.md).

The same subpath exports these types:

| Surface | Types |
| --- | --- |
| Setup | `MemoryHost`, `MemorySetupOptions`, `MemoryRuntime` |
| Tools and identity lookup | `MemoryTool`, `MemoryToolEditor`, `MemoryToolHost`, `ToolCallContext`, `SessionDirectories` |
| Lifecycle | `MemoryLifecycleHost`, `LifecycleHandlers`, `LifecycleRegistration`, `ToolEvent`, `ToolResultEvent`, `ContextEvent`, `PromptEvent`, `CompactionEvent`, `ObservedToolResult` |
| Capture | `MemoryCaptureHost`, `CaptureMessage`, `CaptureTranscript`, `CaptureTurnEnd`, `CaptureLifetime`, `SessionModelRef` |
| Observations and capabilities | `SessionIdentity`, `SessionUsage`, `HostCapabilities` |

Setup registers the shared tools and lifecycle handlers through your supplied
ports. Translate the host's real events into those handlers, preserve tool
schemas and arguments, and apply the offered context text to the actual outgoing
request. Report unavailable capabilities honestly. An adapter with manual tools
only is degraded, not a complete memory integration.

On shutdown, stop accepting new host work and await `runtime.dispose()` through
the host's cooperative cleanup mechanism. Repeated disposal shares the same
cleanup promise. Capture owns its request deadline; an adapter must not add a
timer that abandons cleanup. A declared capture lifetime is verified during
setup and a mismatch rejects setup. An adapter choosing to disable capture on
verification failure must do so before calling setup, while retaining its other
ports. See the [host contract](../internals/host-contract.md) for the complete
identity, context, capture, usage and disposal obligations.

## Supporting operations

`/host` also exports the operations used by the maintained adapters:

- `memoryDirectory()` resolves the configured store using the engine's existing
  permissions policy. Adapter-specific settings can live beneath this directory.
- `readMemoryCommand(name)` returns the shipped `repo-init` or `memory-report`
  command text. Adapters choose where/how to register it without reaching into
  the engine's package files.
- `verifyCaptureLifetime(lifetime)` checks a host's lifetime declaration against
  its `verify()` probe.
  `reportCaptureDisabled(harness)` records a failed probe without its raw error.
- `reportCaptureSkipped(harness, sessionID, reason)` reports queue refusals with
  attribution. Reasons are restricted to `host_shutdown`, `capture_unavailable`
  and `queue_full`; this is not a general-purpose telemetry writer.

`opencode-self-improvement/status` is the optional, same-machine status API used
by OpenCode's TUI. It exports `readStatus(sessionID?)`, `readBlockedWrites({
directory?, sessionID?, limit? })`, and `memoryStatusPaths()` for watching local
changes. Missing repository ownership in `readBlockedWrites` is global-only,
never an administrative view. `readStatus()` without a session reads the latest
machine-wide snapshot; pass a session ID for an active-session panel. These are
local filesystem operations, not remote server RPC or an authorization boundary.

This entry also exports `StatusPayload`, `BlockedRow`, `Measured`, `StoreCounts`,
`SessionStats`, `CacheHealth` and the presentation helpers `cacheHealth`,
`cacheRate`, `fmtBytes`, `fmtMs`, `ledgerIsYoung`, `attributionLines`, `cacheLines`,
`contextLines`, `evidenceWriteLines` and `windowLines`. The status schema and
formatters share the engine's experimental versioning policy. UI rendering,
native command registration and SDK translation remain adapter-owned.

## Verify the package boundary

Run `bun run test:adapter-package` in the engine checkout. It packs this revision,
installs it into an independent temporary consumer with its own TypeScript/Bun
types, and typechecks an adapter importing only public subpaths. Fresh Bun
processes write a gated memory, recall and inject it after restart, verify that
another project cannot see it, and check idempotent cleanup. This initial stage
requires no vendor host SDK, source link or live model.

The same command then copies each production adapter's sources unchanged into
its own package, packs and installs those packages beside the engine, installs
their native SDK types, and typechecks every adapter including OpenCode's TUI.
The engine's bundled adapter directory is removed first, so a private import or
fallback to a bundled adapter cannot make this test pass. No checkout aliases or
linked source trees are available to the consumer.

## Maintained adapters exercise the public API

Pi, oh-my-pi and OpenCode import the engine only through `/host` and `/status`,
including type-only imports. Their relative imports stay within their own
adapter directory. `test/host/import-boundary.test.ts` enforces this policy for
static imports, exports, type references, require calls and lazy imports.

- `bun run test:pi` and `bun run test:oh-my-pi` exercise their real native SDKs.
  Installation scenarios run for both bundled and separately packed adapters,
  checking all tools, restart recall and injection, configuration, native command
  workflows, repository isolation, capture, uninstall and shared-store readback.
- `bun test e2e/load.test.ts` checks native OpenCode loading from source, the
  engine tarball and a separately packed adapter, shipped commands and the TUI
  JSX runtime. The separate adapter also writes, recalls and injects after a
  process restart, and excludes that memory from a different project.
- `bun run test:e2e` exercises OpenCode's host behavior; `bun test ./test/` covers
  the shared runtime and adapters' behavioral conformance.

The native extraction tests also remove the engine's bundled adapters. This
proves those production sources can consume the published boundary. They remain
bundled for distribution; the fixtures do not publish separate adapter packages.
The broader reference/conformance suite remains repository-local, not an
exported test kit. A new adapter still needs native host tests for its own events,
model access and shutdown guarantees; existing adapters do not certify a new
host's behavior.
