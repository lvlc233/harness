---
description: "能力行：文件与观察 provider、subprocess、文件/搜索/git/jobs/tasks/workflow/todo/ask/skills/MCP/LSP/session/memory/web 工具、sandbox 策略、本地 shell 与 shell 工具。"
kind: "package-reference"
---

# @new-harness/bundle-tools

[English](README.md) | 中文

## Summary

`@new-harness/bundle-tools` 导出 `rows`：一串有序的 `RowMount<BaseComposeInput>`，挂 harness 自带的全部能力 provider 与工具插件——`LocalFsProvider`、`FsObservationPolicy`、subprocess 后端、`read_file`/`write_file`/`list_dir`、`find_files`/`search_text`、只读 git 工具、`job_*`、`todo_*`、`ask_user`（给了 `ask` 时）、`<home>/skills` 的 `skill_*`、`<home>/mcp.json` 的 MCP 工具、LSP 工具、`session_*`、memory 工具、`fetch_url` 与可选的 `web_search`、sandbox 策略、`LocalShellProvider` 与 `run_command`。每行原样包住旧的 `new X(ctx, opts)` / `mountX(ctx, opts)`，把它的 disposer 交给行契约。`profileBundle`（`{ id: "@new-harness/bundle-tools", rows }`）是同一串行给 `loadBundles()` 用的包装。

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
await applyRows(ctx, rows, input) // input: 已解析 cwd/home 与 state.route/preset 的 BaseComposeInput
await ctx.tools.execute([{ callId: 'c1', name: 'read_file', arguments: '{"path":"a.txt"}' }])
```

行、挂载顺序与各自的开关（这些开关行也接受 `compose` 行 `config` 里的同名字段，见表格下方）：

| 行 id | 挂载什么 | 关闭方式 |
|---|---|---|
| `fs-provider` | 以 `cwd` 为根的 `LocalFsProvider` | 总是开 |
| `fs-observation` | `FsObservationPolicy` | 总是开 |
| `subprocess` | 本地 subprocess，或 Windows 低完整性后端 | `sandbox: 'windows-low'` 选后者 |
| `tool-fs` | `read_file`、`write_file`、`list_dir` | 总是开 |
| `tool-search` | `find_files`、`search_text` | 总是开 |
| `tool-git` | `git_status`、`git_diff`、`git_log` | 总是开 |
| `jobs` | `ctx.jobs` 任务注册表与 `job_start`/`job_list`/`job_output`/`job_kill` | 总是开 |
| `tasks` | `<home>/tasks` 下的 `ctx.tasks` 持久任务 journal 与 `task_create`/`task_list`/`task_start`/`task_retry`/`task_cancel`；经 `ctx.jobs` 执行 | 总是开 |
| `workflow` | `workflow { script }` 工具：审批后执行 vm 隔离的编排脚本（`agent`/`parallel`/`pipeline`/`phase`/`log`） | 总是开；调用时需要 `ctx.approval` 与 `ctx.subagents` |
| `workspace-snapshot` | `<home>/workspace-snapshots` 上的 `workspace_snapshot_create`/`list`/`diff`/`restore` | 总是开 |
| `agent-messages` | `ctx.agentMessages` 与 `agent_send`/`agent_broadcast`/`agent_inbox` | 总是开 |
| `todo` | `todo_write`、`todo_read` | 总是开 |
| `ask-user` | `ask_user` | 没有 `ask` 回调 |
| `skills` | `<home>/skills` 的 `skill_list`、`skill_load` | `skills: false` 或行 `config: { "enabled": false }` |
| `mcp` | `<home>/mcp.json` 的工具 | `mcp: false` 或行 `config: { "enabled": false }` |
| `lsp` | `<home>/lsp.json` 的工具 | `lsp: false` 或行 `config: { "enabled": false }` |
| `session-tools` | `session_search`、`session_list` | `sessionTools: false` 或行 `config: { "enabled": false }` |
| `memory` | `memory_add`、`memory_search`、`memory_list` | `memory: false` 或行 `config: { "enabled": false }` |
| `web` | `fetch_url`，给了后端再加 `web_search` | 没有 `search` 只去掉 `web_search` |
| `browser` | `BrowserService` + `LocalBrowserProvider`（headless Edge/Chrome），其它行依赖的 provider | 行 `config: { "enabled": false }` |
| `tool-browser` | `browser_open`、`browser_screenshot`；依赖 `browser` provider | 行 `config: { "enabled": false }`；没有 `ctx.browser` 时静默跳过，不声明工具 |
| `sandbox` | 策略门（`LocalSandboxProvider`）、Windows 低完整性，或按平台选 OS provider | `sandbox: false` 或行 `config: { "enabled": false }` |
| `shell-provider` | `LocalShellProvider` | 总是开 |
| `tool-shell` | `run_command` | 总是开 |

`browser` 是 provider 行，`tool-browser` 是消费行：只禁用 provider（profile compose 或 preset `rows` 覆盖）而保留 `tool-browser` 时，harness 不会启动失败——工具行找不到 `ctx.browser` 就跳过挂载，工具面里没有 `browser_open`/`browser_screenshot`；重新启用 `browser` provider 即可恢复。\n\n读 config 的行都声明了 `configSchema`：`skills`、`mcp`、`lsp`、`session-tools`、`memory` 收 `{ "enabled"?: boolean }`，`sandbox` 收 `{ "enabled"?: boolean, "kind"?: "local" | "windows-low" | "os", "access"?: "read-only" | "workspace-write" | "danger-full-access", "deny"?: string[] }`，`browser`/`tool-browser` 收 `{ "enabled"?: boolean, "executablePath"?: string, "timeoutMs"?: number, "waitMs"?: number, "width"?: number, "height"?: number, "maxChars"?: number }`。行 config 压过对应选项，没写的字段回落到 `input.options`（`sandbox` 的 `config.deny` 依次回落到 `options.sandboxDeny` 与 preset 的 `sandboxDeny`），所以不写 config 的 profile 行为与之前完全一致。没有 `configSchema` 的行忽略第三个参数。

## Understand the implementation

provider 排在读它的工具前面：`tool-fs` 要 `ctx.fs`，`tool-shell` 要 `ctx.shell` 与 `ctx.subprocess`，`sandbox` 必须排在 `tool-shell` 之前才能看见每条命令。bundle 内的顺序复现旧的 `createHarness` 顺序；相对 `@new-harness/base` 旧函数体只有 `plugins`（现在是 host 行）与会话之后的工具换了位置，而工具行不依赖它们。

被关闭的行返回 `undefined` 而不是空 disposer：行契约只在真有东西要清时注册清理。启用的行直接返回挂载函数本来就有的 disposer，所以 `ctx.fiber.dispose()` 会按挂载逆序拆掉工具、定时器与 MCP/LSP 客户端。`ask-user` 与 `web` 以入口提供的回调（`ask`、`search`）为条件；没有回调时工具直接不存在，不会留一个空壳。

`sandbox` 把 `state.preset?.sandboxDeny` 当成 `options.sandboxDeny` 的后备，所以这个 bundle 必须排在 core 的 `session` 行之后。`sandbox: 'windows-low'` 把限制与命令执行都换成低完整性后端。`kind: "os"` 时按平台挂 OS provider：Windows 是 `WindowsOsSandboxProvider`（workspace-write/read-only，`partial`），Linux 是 `LinuxBwrapSandboxProvider`（read-only/workspace-write，`full`），macOS 是 `MacosSeatbeltSandboxProvider`（`full`），`access: "danger-full-access"` 挂 `FullAccessSandboxProvider`，没有实现的平台挂总是 `SANDBOX_UNAVAILABLE` 的 provider——都不会让 shell 裸跑。`kind: "os"` 用本地 subprocess 后端（runner 自己负责限制），因此不要同时把 `sandbox` 选项设成 `'windows-low'`。生效访问级别只从 sandbox 行的 config（`enabled`/`kind`/`access`）解析一次，没写时回落 `options.sandbox`；组装期会把这个值折回选项，所以 `subprocess` 不可能挂出与真正生效策略不一致的后端：关掉 sandbox 行就既不挂策略、也留本地 subprocess。`config.deny` → `options.sandboxDeny` → preset `sandboxDeny` 这条链对所有后端都生效，windows-low 与 OS provider 也一样。

## Further Exploration

- [`@new-harness/bundle-core`](../core/README.md)——这些行挂在其上的服务。
- [`@new-harness/tool-fs`](../../fs/tool-fs/README.md)、[`@new-harness/tool-search`](../../fs/tool-search/README.md)、[`@new-harness/tool-git`](../../git/tool-git/README.md)、[`@new-harness/tool-shell`](../../shell/tool-shell/README.md)、[`@new-harness/tool-web`](../../web/tool-web/README.md)——工具插件本体。
- [`@new-harness/mcp`](../../mcp/mcp/README.md) 与 [`@new-harness/lsp`](../../lsp/lsp/README.md)——这个 bundle 启动的长连接客户端。
- [`@new-harness/sandbox-local`](../../sandbox/sandbox-local/README.md) 与 [`@new-harness/sandbox-windows-low`](../../sandbox/windows-low/README.md)——两种限制后端。
- [`@new-harness/skill`](../../skill/skill/README.md)——`<home>/skills` 发现。

## Model Experience

### What the model sees

每个启用行的工具 schema。关掉一行就把它的 schema 从每次请求里去掉，这是 profile 改变模型能力的主要手段。

### Token effect

每个挂载的工具把自己的名字、描述与 JSON schema 带进请求。`skills` 只把发现结果放进自己的工具结果；`mcp` 在至少配置一个服务器时注册一段 `MCP resource servers` 系统提示词。

### KV Cache effect

增删工具会改请求的工具列表，也就是改 prompt 前缀；工具集稳定时缓存才热。

## Known Limitations and Deferred Work

- **条件只有整行开关。** 每行由 `HarnessOptions` 整体开关，行内没有按工具过滤；preset 的 `tools` 通过 agent scope 收窄 schema 可见面（`ScopedTools`），`guard` 在 execute 时生效。
- **依赖 preset 的行。** `sandbox` 读解析后的 preset；不跑 core 的 `session` 行就组这个 bundle，会静默丢掉 preset 的禁用列表。
- **关掉 sandbox 等于不能执行命令。** 没有挂 sandbox provider 时（`enabled: false`、`sandbox: false`、或删掉该行），`run_command` 返回 `sandbox unavailable: no sandbox provider mounted; command not run`，`job_start` 以 `job rejected: no sandbox provider mounted` 拒绝，而不是裸跑。这是刻意的：要执行命令就得挂上 sandbox provider。
- **进程型客户端。** MCP 与 LSP 行会起服务/进程；起失败由它们自己的包处理，不在这里。
- **不能换序。** 数组是冻结的；想换顺序的调用方自己组列表。

## Dev Note

每行函数体就是旧的 `createHarness` 那一行，原样搬来：同样的选项对象、同样的条件、同样的 unmount。行为因此不变，拆分也能逐行审。工具包新增选项时，这里与 `HarnessOptions` 要一起改。
