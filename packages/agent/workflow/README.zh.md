---
description: "Workflow 脚本编排：独立子进程运行时 + 受限 RPC（agent()/parallel()/pipeline()/phase()/log()），硬并发/总量/item/时间上限，执行前经 ctx.approval 审阅脚本。"
kind: "package-reference"
---

# @new-harness/workflow

[English](README.md) | 中文

## Summary

`@new-harness/workflow` 运行模型写的 JavaScript 脚本，编排 subagent 并返回 JSON。脚本可调用 `agent(prompt, {label?, provider?})`、`parallel(thunks)`、`pipeline(items, ...stages)`、`phase(name)` 与 `log(message)`；支持顶层 `await`，最后必须 `return <可 JSON 序列化的值>`。脚本**运行在独立 Node 子进程**，不在宿主：宿主只接受五种 RPC，并强制并发、总量、item 数与同步片/整体时间上限；超时、取消、崩溃会 SIGKILL 子进程并中断已启动 subagent。执行前工具通过 `ctx.approval`（或注入的 `approve`）审阅脚本原文；拒绝或无审批通道时 `isError`，不 fork、不启动 subagent。子进程不是 OS 沙箱：它仍以同一用户、同样的文件/网络权限运行；真正的控制是宿主上限与审批。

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

一行挂载工具；执行时它需要 `ctx.approval`（或 `options.approve`），真正扇出还需要 `ctx.subagents` 与调用方 agent。挂载时不会触碰这些服务。

```text
import { mountWorkflowTool } from '@new-harness/workflow'

const dispose = mountWorkflowTool(ctx, { cwd, timeoutMs: 120_000, maxScriptLength: 20_000 })
```

模型调用 `workflow`，只有一个必填字符串：

```json
{
  "script": "phase('review'); const reviews = await parallel([() => agent('Review src/a.ts'), () => agent('Review src/b.ts')]); return { reviews }"
}
```

脚本是普通 JavaScript（不是 TypeScript），在子进程里作为 async 函数运行（可用顶层 `await`），最终 `return` 必须可 JSON 序列化；不写 `return` 得到 `null`。`agent()` 选项：`label`（展示名）、`provider`（模型 provider，作为 subagent `route.provider` 转发）。`parallel(thunks)` 并发运行零参函数，受并发上限约束，结果按输入顺序返回。`pipeline(items, ...stages)` 每个 item 顺序过 stage，不同 item 并发；stage 收到 `(previousValue, originalItem, index)`。`phase()`/`log()` 只记录进度。

工具结果是 JSON 文本。成功为 `{ ok: true, result, agentsStarted, agents, phases, logs, durationMs }`；失败为 `{ ok: false, error, errorKind, agentsStarted, agents, phases, logs, durationMs }` 且 `isError: true`。`agents` 始终保留已完成/失败的 subagent 记录，脚本抛错、被杀或超时也能看到已完成工作。

程序化调用可绕过工具：

```text
import { runWorkflowScript } from '@new-harness/workflow'

const outcome = await runWorkflowScript(script, {
  async runAgent(prompt, options, signal) { return await mySubagent(prompt, signal) },
}, {
  timeoutMs: 30_000,
  maxConcurrentAgents: 4,
  maxTotalAgents: 16,
  maxParallelItems: 32,
  syncSliceTimeoutMs: 5_000,
})
```

### 上限

| 选项 | 默认 | 含义 |
|---|---|---|
| `timeoutMs` | 120000 | 从 fork 到结算的整次运行 |
| `syncSliceTimeoutMs` | 5000 | 子进程内脚本初始同步片 |
| `maxConcurrentAgents` | 8 | 同时运行的 `agent()`；超出排队 |
| `maxTotalAgents` | 32 | 单次运行 `agent()` 总数（含排队） |
| `maxParallelItems` | 64 | 单次 `parallel()` / `pipeline()` 的 item 数 |
| `maxScriptLength` | 20000 | 脚本字符数 |

## Understand the implementation

### 子进程与 RPC

宿主 fork `child.ts`（仓库由 tsx 启动，TS 子进程继承 loader），通过 Node IPC 发送脚本与 caps 快照，只接受 `agent`、`parallel`（校验 item 数）、`pipeline`（校验 item 数）、`phase`、`log` 消息。子进程在只含这五个函数的 `vm` context 里执行脚本；脚本上下文没有 `require`/`process`/`fs`/`fetch`，`eval`/`Function` 被禁。vm timeout 只约束初始同步片；宿主整体计时器才是真正截止时间。

### 并发、总量与取消

宿主用信号量控制 `maxConcurrentAgents`；超过并发上限的请求按顺序排队，不会同时启动。独立计数器在启动前拒绝第 `maxTotalAgents + 1` 个 `agent()`；该拒绝是普通 Promise rejection，脚本可 catch。`parallel()`/`pipeline()` 的 item 数在宿主侧、子进程运行前校验。整体超时、外部 `AbortSignal` 或子进程退出/崩溃时，宿主 SIGKILL 子进程、abort 所有已启动 subagent、清空队列且不启动，返回 `ok: false`，`errorKind` 为 `timeout`/`cancelled`/`crash`；phases、logs、已完成 agent 记录保留。

### 结果与失败

脚本失败（throw、语法错误、返回值不可 JSON）变成 `ok: false`，`errorKind` 为 `invalid-script`/`script`/`invalid-result`。`agent()` 失败 reject，记录保留错误，脚本可 `try/catch`；脚本级失败不会把失败 agent 静默变成 `null`。子进程发完终态即退出；脚本留下的挂起 Promise 不会拖住工具返回。

### 工具层与审批

工具解析 `options.approval ?? ctx.approval` 与 `options.approve`，发送 `{ kind: 'command', command: script, cwd, tool: 'workflow' }`；拒绝或无 provider 时在 fork 前返回 `isError`。批准后以调用方 agent 为 parent 启动 subagent；每个 activation 在 `finally` dispose，abort 会中断已启动 subagent。工具结果不流式输出模型文本，只返回最终 JSON 包络。

## Further Exploration

- [`@new-harness/tool-team`](../tool-team/README.md) — `team` 工具与独立的步骤式 workflow。
- [`@new-harness/subagent`](../subagent/README.md) — activation 树、深度与释放。
- [`@new-harness/approval`](../../approval/approval/README.md) — 脚本审阅走的审批 seam。

## Model Experience

### 模型看到什么

一个工具 schema（`workflow` + `script` 字符串）与一个 JSON 结果包络：脚本值、agent 记录（prompt、label、文本/错误）、phases、logs、耗时。模型看不到 subagent 中间消息或部分流。

### Token 影响

只有最终包络进父上下文；subagent 轮次独立计费；脚本决定返回什么。

### KV Cache 影响

无直接影响：工具只加一个 schema 与末尾结果，不把 workflow 状态注入 system prompt。

## Known Limitations and Deferred Work

- **子进程不是 OS 沙箱。** 它以同一用户运行，继承环境变量与正常文件/网络权限；vm/context 只挡脚本语言面，不能当安全边界。
- **脚本原文是审批单位。** 请求用 `kind:'command'` 携带整段脚本，provider 只能整段放行/拒绝，不能逐个 `agent()` 审阅。
- **工具层还没有用户取消通道。** 引擎接受 `AbortSignal`，但工具调用链未暴露取消；目前只有整体超时会取消。
- **上限是引擎默认值，未走 profile 配置。** 并发/总量/item/时间选项属于 `runWorkflowScript`/`mountWorkflowTool`，尚未经 `bundle/tools` 暴露。
- **没有持久化、后台运行、嵌套 workflow 或重连。** 一次运行只活在一次工具调用里，重启即丢。
- **没有 OS 隔离或环境清理。** 若脚本逃出 vm（vm 不保证挡得住），子进程继承的密钥可达。

## Dev Note

宿主拥有编排与上限；子进程只负责脚本执行与五个 RPC。OS 隔离属于未来的 sandbox 集成，不在本包。
