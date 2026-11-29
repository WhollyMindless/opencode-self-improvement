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

## Verify the package boundary

Run `bun run test:adapter-package` in the engine checkout. It packs this revision,
installs it into an independent temporary consumer with its own TypeScript/Bun
types, and typechecks an adapter importing only the public subpath. Fresh Bun
processes write a gated memory, recall and inject it after restart, verify that
another project cannot see it, and check idempotent cleanup. No vendor host SDK,
source link or live model is required.

This checks packaging and the shared engine through an external consumer. It
does not certify a real host's event delivery, capture or shutdown behavior.
The broader reference/conformance suite remains repository-local; it is not
exported as an external test kit by this API. Each real adapter still needs
tests against its native loader, events, model API and lifecycle. Native commands
and UI integrations remain the adapter's responsibility.

## Existing adapter migration gaps

The maintained adapters still import setup and contract types from their
internal source paths. Those imports can use this public entry point, but
moving the complete adapters to separate packages requires more API design:

- Pi and oh-my-pi load their configuration relative to the internal `memoryRoot`
  helper and use internal attribution/evidence writers for dropped captures.
- oh-my-pi also calls the internal `verifyCaptureLifetime` helper before setup
  so a failed probe can disable capture without preventing memory tools from
  loading. This entry point exports the lifetime type, not that helper.
- OpenCode's server-side setup and contract imports fit this API, but its TUI
  reads internal store paths, status payloads, status files and report helpers.
  Its command installer also reads command assets from the engine's package
  layout; extracting it needs an explicit resource-delivery arrangement.

These dependencies have not been made public or migrated by this change.
The packaged consumer demonstrates a small independent integration, not parity
with every maintained adapter. Before extracting a production adapter, decide
which missing operations belong in a supported engine API and which belong
inside that adapter, then verify the complete adapter against an installed
engine package with no private imports.
