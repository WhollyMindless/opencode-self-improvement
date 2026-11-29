# Memory for oh-my-pi

An oh-my-pi adapter for this project's memory engine. It provides
fourteen memory tools, relevant context, automatic turn-end and compaction capture,
native memory commands, and per-harness statistics. Memories can be shared with
OpenCode using the same store and project directory.

Tested with **oh-my-pi 19.2.1 and Bun 1.4.4**. Upstream Pi and dsh are not supported
by this adapter. The implementation is under consideration in
[PR #561](https://github.com/abogartz/opencode-self-improvement/pull/561);
it is not yet in the published npm release.

**Auto-capture is enabled by default in interactive/RPC sessions.** Print/JSON
runs must fit the host shutdown grant; the default request deadline does not fit
oh-my-pi 19.2.1, so those runs record a refusal before generation (see Limits). It can make an additional call to your
selected model using conversation text after a best-effort credential scrub.
Thinking blocks and raw tool results are excluded. Normal provider charges apply.
Use `autoCapture: false` below to turn those calls off.

## Install from this checkout

Check `bun --version` and `omp --version`. From this repository's directory:

```sh
bun install --frozen-lockfile
omp plugin install .
omp plugin list
```

Keep the checkout: oh-my-pi links to a local directory. **Restart oh-my-pi** after
installing or updating the plugin. Launch it in the project whose memories you
want to use. No separate capture wrapper or memory-specific API key is required;
the host supplies its model SDK and credential resolver.

For a fresh checkout of the review branch:

```sh
git clone https://github.com/abogartz/opencode-self-improvement.git opencode-memory
cd opencode-memory
git fetch origin pull/561/head:try-oh-my-pi
git switch try-oh-my-pi
bun install --frozen-lockfile
omp plugin install .
```

These commands create a separate directory. If you already have a checkout, use
that checkout's installation instructions above. For a packed installation that
does not depend on the source checkout, see the
[installation reference](docs/reference/oh-my-pi.md#install-a-packed-copy).

## Share an existing OpenCode store

Set `OPENCODE_MEMORY_DIR` to the same absolute directory in both launch
environments. For example, in PowerShell:

```powershell
$env:OPENCODE_MEMORY_DIR = 'C:\Users\YourName\agent-memory'
omp
```

Use your existing store path to retain its memories. This setting selects a store;
it does not copy or migrate one. Start both harnesses in the same project directory
for project-scoped sharing. Memories explicitly saved as global remain eligible
across projects. Relevance selection still determines what reaches each request.

## Verify it

1. Run `/memory-report` to check status and per-harness statistics. `/memory`
   belongs to oh-my-pi's built-in memory backend, not this plugin.
   Run `/repo-init` to derive build/test command memories; `/repo-init force` refreshes them.
2. Have it read a project file and use `memory_remember` to save a verified fact.
3. Start a fresh session in the same project and recall that fact with `memory_recall`.
4. To exercise auto-capture, discuss a durable, verified project fact and finish the
   turn without explicitly saving it. Check `memory_status` and `memory_evidence`
   for capture activity, then recall any accepted memory in a fresh session.

Capture is selective: short conversations, cooldowns, duplicate facts, and the
write gates can produce no new memory. Absence of a row alone does not mean capture
is broken. `memory_remember` remains the direct way to request a save.

The adapter runs the same behavioral conformance suite as OpenCode and the
reference harness. Real SDK/CLI checks additionally cover installation, model
completion, compaction, shutdown, commands and sharing. See the
[acceptance coverage](docs/reference/oh-my-pi.md#acceptance-coverage) for the
supported scope and the distinction between fixture and real-host evidence.

## Configure or disable auto-capture

Create `oh-my-pi.json` in your memory directory (`OPENCODE_MEMORY_DIR`, or
`~/.config/opencode/memory` by default):

```json
{
  "autoCapture": false,
  "injectBudget": 1200
}
```

Restart oh-my-pi after editing. The normal plugin registration reads this file;
no wrapper is needed. Set `OMP_MEMORY_CONFIG` to an absolute JSON file path to use
a different location. An explicitly selected missing or invalid file is an error.
Use JSON booleans, not quoted strings.

To retain turn-end capture but disable capture during compaction, set
`"captureOnCompact": false`. Set `"captureModel": "provider/model-id"` to select
a model from the host registry. Omit these settings to use automatic capture with
the session's model. See the [configuration reference](docs/reference/oh-my-pi.md#configure-the-adapter)
for more options and programmatic overrides.

## Ask an agent to install it

Give an agent this explicit task from the checkout:

> Read `README.oh-my-pi.md` and install this checkout's memory plugin into my
> oh-my-pi installation. Check the Bun and oh-my-pi versions first. Use the
> documented local-directory installation and keep automatic capture enabled.
> Preserve my existing memories and configuration. If I provided an existing
> shared memory directory, use it rather than creating a different store.
> Verify registration with `omp plugin list`, report the installed path and
> versions, and tell me when to restart oh-my-pi. After restart, verify the memory
> tools with `memory_status` and a remember/recall check in this project.

An agent can run the install commands with your authorization. Installing the
plugin does not load it into an already running session; the restart and subsequent
tool check are separate steps. This README is guidance, not an auto-install hook.

## Limits and removal

Capture uses the host SDK's default output budget. The shared request deadline
is 60 seconds, configurable with `"captureRequestTimeoutMs": 60000`; it starts
with the capture request, independently of shutdown. A timeout aborts the request
and records `request_timeout`.

In interactive/RPC sessions, capture runs in the background. oh-my-pi 19.2.1 grants
shutdown handlers two seconds. Startup verifies that grant against the installed
dispatcher (about two seconds once per process). On exit, unfinished requests are
aborted and recorded as `host_shutdown`; completed answers finish their writes.
There is no additional 500 ms or 1 second cleanup race.

The allowance comes from the installed SDK, so a verified host budget change
does not require an adapter update. If the export is absent or the dispatcher
cannot verify it, startup disables automatic capture and reports
`unverified_host_lifetime` in evidence plus a console warning. Memory tools,
commands, recall and context injection remain available. Check host compatibility
and restart after correcting the mismatch; no capture request starts while the
contract is unverified.

Print/JSON runs cannot assume the session will remain open. The core refuses a
capture whose request deadline does not fit the verified host grant, recording
`insufficient_host_grant` without making a provider call. With the default deadline,
this means no automatic capture in oh-my-pi print/JSON mode. A deliberately shorter
request deadline can opt into that limited allowance. Forced termination cannot
guarantee persistence or a final receipt. `/memory-report` shows terminal reasons.

Compaction capture uses a snapshot taken before summarization and starts only
after successful compaction. Cancelled attempts do not start capture. The native
commands run without a model turn; OpenCode's interactive memory panel is specific
to OpenCode. Hosted-provider and interactive UI coverage is still limited; tests
use the real SDK and CLI with scripted local and runtime-registered providers.

```sh
omp plugin uninstall opencode-self-improvement
```

Uninstalling removes the registration, not your memory store. See the
[full adapter reference](docs/reference/oh-my-pi.md) for context delivery,
compaction, statistics, and their remaining limits.
