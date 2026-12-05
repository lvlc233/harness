---
description: "Capability composition rows: filesystem/observation providers, subprocess, file/search/git/jobs/tasks/workflow/todo/ask/skills/MCP/LSP/session/memory/web tools, sandbox policy, local shell, and the shell tool."
kind: "package-reference"
---

# @new-harness/bundle-tools

English | [中文](README.zh.md)

## Summary

`@new-harness/bundle-tools` exports `rows`, an ordered list of `RowMount<BaseComposeInput>` that mounts every capability provider and tool plugin the harness ships: `LocalFsProvider`, `FsObservationPolicy`, the subprocess backend, `read_file`/`write_file`/`list_dir`, `find_files`/`search_text`, the read-only git tools, `job_*`, `todo_*`, `ask_user` (when `ask` is given), `skill_*` from `<home>/skills`, MCP tools from `<home>/mcp.json`, LSP tools, `session_*`, memory tools, `fetch_url` plus optional `web_search`, the sandbox policy, `LocalShellProvider`, and `run_command`. Every row wraps the old `new X(ctx, opts)` / `mountX(ctx, opts)` call and hands its disposer to the row contract. `profileBundle` (`{ id: "@new-harness/bundle-tools", rows }`) is the same list wrapped for `loadBundles()`.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

```text
import { Context } from 'cordis'
import { applyRows } from '@new-harness/profile'
import { rows } from '@new-harness/bundle-tools'

const ctx = new Context()
await applyRows(ctx, rows, input) // input: BaseComposeInput with resolved cwd/home and state.route/preset
await ctx.tools.execute([{ callId: 'c1', name: 'read_file', arguments: '{"path":"a.txt"}' }])
```

Rows, in mount order, with the option that switches each off (the switch rows also accept the same switch as a `compose` row `config`, shown below the table):

| Row id | Mounts | Off switch |
|---|---|---|
| `fs-provider` | `LocalFsProvider` rooted at `cwd` | always on |
| `fs-observation` | `FsObservationPolicy` | always on |
| `subprocess` | local subprocess, or the Windows low-integrity backend | `sandbox: 'windows-low'` picks the latter |
| `tool-fs` | `read_file`, `write_file`, `list_dir` | always on |
| `tool-search` | `find_files`, `search_text` | always on |
| `tool-git` | `git_status`, `git_diff`, `git_log` | always on |
| `jobs` | the `ctx.jobs` registry plus `job_start`/`job_list`/`job_output`/`job_kill` | always on |
| `tasks` | `ctx.tasks` durable task journal under `<home>/tasks` plus `task_create`/`task_list`/`task_start`/`task_retry`/`task_cancel`; executes through `ctx.jobs` | always on |
| `workflow` | the `workflow { script }` tool: approval-gated, vm-isolated script orchestration over `agent`/`parallel`/`pipeline`/`phase`/`log` | always on; needs `ctx.approval` and `ctx.subagents` at call time |
| `workspace-snapshot` | `workspace_snapshot_create`/`list`/`diff`/`restore` over `<home>/workspace-snapshots` | always on |
| `agent-messages` | `ctx.agentMessages` plus `agent_send`/`agent_broadcast`/`agent_inbox` | always on |
| `todo` | `todo_write`, `todo_read` | always on |
| `ask-user` | `ask_user` | no `ask` callback |
| `skills` | `skill_list`, `skill_load` from `<home>/skills` | `skills: false` or row `config: { "enabled": false }` |
| `mcp` | tools from `<home>/mcp.json` | `mcp: false` or row `config: { "enabled": false }` |
| `lsp` | tools from `<home>/lsp.json` | `lsp: false` or row `config: { "enabled": false }` |
| `session-tools` | `session_search`, `session_list` | `sessionTools: false` or row `config: { "enabled": false }` |
| `memory` | `memory_add`, `memory_search`, `memory_list` | `memory: false` or row `config: { "enabled": false }` |
| `web` | `fetch_url`, plus `web_search` when a backend is supplied | no `search` backend removes `web_search` only |
| `browser` | `BrowserService` + `LocalBrowserProvider` (headless Edge/Chrome), the provider other rows depend on | row `config: { "enabled": false }` |
| `tool-browser` | `browser_open`, `browser_screenshot`; depends on the `browser` provider | row `config: { "enabled": false }`; when `ctx.browser` is absent the row skips silently and declares no tools |
| `sandbox` | a policy gate (`LocalSandboxProvider`), the Windows low-integrity sandbox, or a platform OS provider | `sandbox: false` or row `config: { "enabled": false }` |
| `shell-provider` | `LocalShellProvider` | always on |
| `tool-shell` | `run_command` | always on |

`browser` is a provider row and `tool-browser` is a consumer row: disabling the provider (profile compose or a preset `rows` override) while leaving `tool-browser` enabled does not fail the harness — the tool row finds no `ctx.browser` and skips mounting, so `browser_open`/`browser_screenshot` are simply absent from the tool surface. Re-enable the `browser` provider to get them back.\n\nThe rows that read config declare a `configSchema`: `skills`, `mcp`, `lsp`, `session-tools` and `memory` take `{ "enabled"?: boolean }`, `sandbox` takes `{ "enabled"?: boolean, "kind"?: "local" | "windows-low" | "os", "access"?: "read-only" | "workspace-write" | "danger-full-access", "deny"?: string[] }`, and `browser`/`tool-browser` take `{ "enabled"?: boolean, "executablePath"?: string, "timeoutMs"?: number, "waitMs"?: number, "width"?: number, "height"?: number, "maxChars"?: number }`. The row config wins over the matching option and fields it omits fall back to `input.options` (for `sandbox`, `config.deny` falls back to `options.sandboxDeny` and then to the preset's `sandboxDeny`), so a profile that writes no config behaves exactly as before. Rows without a `configSchema` ignore the config argument.

## Understand the implementation

Providers come before the tools that read them: `tool-fs` needs `ctx.fs`, `tool-shell` needs `ctx.shell` and `ctx.subprocess`, and `sandbox` must mount before `tool-shell` so the policy sees every command. The order inside the bundle reproduces the old `createHarness` order; the only rows that moved relative to `@new-harness/base`'s old body are `plugins` (now a host row) and the post-session tools, neither of which the tool rows depend on.

Disabled rows return `undefined` instead of a no-op disposer: the row contract only registers a cleanup when there is something to clean up. Enabled rows return the disposer that the mount function already produced, so `ctx.fiber.dispose()` tears down tools, timers, and MCP/LSP clients in reverse mount order. `ask-user` and `web` are conditional on callbacks the entrance supplies (`ask`, `search`); without them the tool is simply absent, never a stub.

`sandbox` reads `state.preset?.sandboxDeny` as the fallback for `options.sandboxDeny`, so this bundle must run after the core `session` row resolved the preset. `sandbox: 'windows-low'` swaps in the low-integrity backends for both confinement and command execution. With `kind: "os"` it mounts the platform OS provider: `WindowsOsSandboxProvider` on Windows (workspace-write/read-only, `partial`), `LinuxBwrapSandboxProvider` on Linux (read-only/workspace-write, `full`), `MacosSeatbeltSandboxProvider` on macOS (`full`), `FullAccessSandboxProvider` for `access: "danger-full-access"`, and an always-`SANDBOX_UNAVAILABLE` provider on a platform with no implementation — none of them leave the shell unconfined. `kind: "os"` keeps the local subprocess backend because the runner owns confinement, so do not also set the `sandbox` option to `'windows-low'`. The effective access is resolved once from the sandbox row `config` (`enabled`/`kind`/`access`) falling back to `options.sandbox`, and assembly folds that same value back into the options, so `subprocess` cannot pick a different backend than the mounted policy: turning the sandbox row off mounts no policy and also leaves `subprocess` on the local backend. The `config.deny` → `options.sandboxDeny` → preset `sandboxDeny` chain applies to every backend, windows-low and the OS providers included.

## Further Exploration

- [`@new-harness/bundle-core`](../core/README.md) — the services these rows mount on top of.
- [`@new-harness/tool-fs`](../../fs/tool-fs/README.md), [`@new-harness/tool-search`](../../fs/tool-search/README.md), [`@new-harness/tool-git`](../../git/tool-git/README.md), [`@new-harness/tool-shell`](../../shell/tool-shell/README.md), [`@new-harness/tool-web`](../../web/tool-web/README.md) — the tool plugins.
- [`@new-harness/mcp`](../../mcp/mcp/README.md) and [`@new-harness/lsp`](../../lsp/lsp/README.md) — the long-running clients this bundle starts.
- [`@new-harness/sandbox-local`](../../sandbox/sandbox-local/README.md) and [`@new-harness/sandbox-windows-low`](../../sandbox/windows-low/README.md) — the two confinement backends.
- [`@new-harness/skill`](../../skill/skill/README.md) — `<home>/skills` discovery.

## Model Experience

### What the model sees

The tool schemas of every row that is enabled. Disabling a row removes its schemas from every request, which is the main way a profile changes what the model can do.

### Token effect

Each mounted tool contributes its name, description, and JSON schema to the request. `skills` adds its discovered entries to its own tool results; `mcp` adds a `MCP resource servers` system-prompt section when at least one server is configured.

### KV Cache effect

Removing or adding tools changes the request's tool list and therefore the prompt prefix; a stable tool set keeps the cache warm.

## Known Limitations and Deferred Work

- **All-or-nothing conditions.** Each row is on/off from `HarnessOptions`; there is no per-tool filter inside a row. Preset `tools` narrows the schema surface through the agent scope (`ScopedTools`), and `guard` runs at execute time.
- **Preset-dependent rows.** `sandbox` reads the resolved preset; composing this bundle without the core `session` row silently loses the preset denylist.
- **Sandbox off means no command execution.** With no sandbox provider mounted (`enabled: false`, `sandbox: false`, or the row deleted), `run_command` returns `sandbox unavailable: no sandbox provider mounted; command not run` and `job_start` rejects with `job rejected: no sandbox provider mounted` instead of running unconfined. That is deliberate: mount a sandbox provider to execute commands.
- **Process-bound clients.** MCP and LSP rows start servers/processes; a failed server is handled by their packages, not here.
- **No reordering.** The array is frozen; a caller wanting a different order composes its own list.

## Dev Note

Each row body is the old `createHarness` line, unchanged: same options object, same conditional, same unmount. That keeps behavior identical and makes the split reviewable line by line. When a tool package gains a new option, add it here and in `HarnessOptions` together.
