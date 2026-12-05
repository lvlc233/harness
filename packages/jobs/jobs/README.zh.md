---
description: "后台任务系统：ctx.jobs 注册表（注册/结算/有界输出环/模型游标/owner 隔离）、进程本地实现，以及 job_start / job_list / job_output / job_kill 四个工具。"
kind: "package-reference"
---

# @new-harness/jobs

[English](README.md) | 中文

## Summary

`@new-harness/jobs` 提供 `ctx.jobs` 与四个模型工具：`job_start`、`job_list`、`job_output`、`job_kill`。每个任务有稳定 id（`<kind>-<16 位小写十六进制>`）、kind、label、owner 会话、发起它的工具、状态（`running` / `stopping` / `completed` / `killed` / `failed`）、退出码、起止时间与一个有界的输出环。当这个 job 是某个持久 task 的一次 attempt（`task_start` / `task_retry`）时，投影里的 `tool` 会写明入口，`/api/jobs` 就是 attempt 级视图；产品级状态在 task 记录上。读取分成两条路径：模型侧 `read()` 推进该任务的游标、只把新内容交给模型；人类观察 `readAt()` 按绝对字节偏移读同一份环，从不移动游标。注册与结算同步写 owner 会话的 `job/start` / `job/end` 事件，所以 resume 之后仍能列出历史任务，但**不会重放执行**——输出环只活在进程里。任务按 owner 隔离：别的会话读不到、也停不了；`owner` 省略的任务对任何调用方开放。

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

行里只调用一个挂载函数：`ctx.jobs` 缺席时先建本地注册表，再声明四个工具。

```text
import { mountJobTools } from '@new-harness/jobs'

mountJobTools(ctx, {
  cwd: process.cwd(),
  approve: async () => true, // 缺省走 ctx.approval，再缺省拒绝
  retainBytes: 256 * 1024,   // 运行期输出保留量
})
```

工具：

- `job_start { command }` → 任务投影 JSON（id、kind、label、owner、tool、status、时间、输出字节数）；
- `job_list {}` → 当前会话可见的任务（自己的 + 无主任务）；
- `job_output { id, offset?, tail? }` → 不带 `offset` 时从模型游标读到末尾并推进游标；带 `offset` 时按绝对字节偏移重读、不消耗游标；`tail` 只裁剪返回文本；
- `job_kill { id }` → 取消并等结算，返回 `{ id, status, detail? }`。

服务 API（`ctx.jobs`）：

| 方法 | 语义 |
|---|---|
| `start(spec)` | 预检 kind/label/run 与并发上限，注册后异步调用生产方，立即返回 `running` 投影 |
| `list(owner?)` | 给 owner：自己的任务 + 无主任务；省略 owner：只有无主任务；按启动时间从新到旧 |
| `get(id, owner?)` | 可见性检查后的投影；不可见与不存在同样返回 `undefined` |
| `read(id, owner?)` | 模型游标读取，返回 `{ job, output, from, nextOffset, lostBytes }` |
| `readAt(id, owner?, offset)` | 人类观察读取，绝对字节偏移，不移动游标 |
| `wait(id, owner?, timeoutMs?)` | 等结算或超时，返回 `{ job, timedOut }` |
| `kill(id, owner?, reason?)` | 改 `stopping`、调生产方取消、等结算；超时强制结算为 `killed` |
| `remove(id, owner?)` | 丢掉已结算任务的记录 |

选项（全部可选）：`maxConcurrentJobsPerOwner`（默认 10，无主任务单独一个桶）、`retainBytes`（运行期保留，默认 256 KiB）、`settledRetainBytes`（结算后保留，默认 16 KiB）、`killTimeoutMs`（默认 5 秒）。

启动任务与 `run_command` 同序：先审批（缺省拒绝）、再 sandbox `prepare()`，拿不到 sandbox 时拒绝而不是裸跑；预检通过后才注册，拒绝不会留下 id 或执行资源。

## Understand the implementation

### 环与游标

每个任务一份 `OutputRing { text, start, total }`：`start` 是环里第一个字节的绝对偏移，`total` 是累计追加的字节数。追加时按 `retainBytes` 从头部丢弃（UTF-8 安全，不切开多字节字符），`readAt(offset)` 在 `offset < start` 时从 `start` 开始并报告 `lostBytes`。结算时把环收到 `settledRetainBytes`，但**不丢模型游标尚未消费的字节**：模型第一次终态读取会拿到运行期保留的全部未读输出，那次读取之后环才收缩。`stderr` 与 `stdout` 都进环；`log` 通道只到观察者，不进模型可见输出。

### 结算与生命周期

`settle()` 只生效一次：从生产方结果与取消原因得出终态（已经请求过取消的任务一律是 `killed`，即使生产方只看到「退出码 1 / 信号」），裁环，写 `job/end`，广播 `jobs/settled`，再释放等待方。`job/start` 在注册提交时同步追加；`job/end` 在结算提交时同步追加。追加失败只写 stderr，不阻塞执行：消费方必须把缺少结算的记录保留为不完整历史。

任务注册表还广播两个 Cordis 事件：`jobs/start(job)` 与 `jobs/settled(job)`。没有会话内推送通道的入口（Web 任务页）据此轮询 `/api/jobs`；CLI 在 REPL 里直接读注册表。完成通知的持久形态就是 `job/end`。

### owner 与释放

owner 是启动任务的会话 id，工具从 `context.agent.sessionId` 取。可见性规则：无主任务对任何调用方开放，有主任务只对同一 owner 开放；不可见按「不存在」处理，不泄漏别人的 id。释放时取消所有存活任务并等生产方结算；取消抛错或超时就把记录强制标成 `killed`（detail 写明 teardown），不让释放卡住。

### 进程树

`shell: true` 在 Windows 上起的是 `cmd.exe`：只 kill 壳进程会留下真正干活的孙进程（继续写管道，任务迟迟不结算）。所以 Windows 用 `taskkill /T /F` 先结束整棵树，失败才退回 `kill()`；其它平台直接 `kill()`。

## Further Exploration

- [`@new-harness/record`](../../core/record/README.md)——`job/start` / `job/end` 事件形状与「不完整历史」约定。
- [`@new-harness/tool-shell`](../../shell/tool-shell/README.md)——前台命令，共用同一套审批与 sandbox。
- [`@new-harness/host-api`](../../host/api/README.md)——`/api/jobs` 的 HTTP 投影。
- [`apps/cli`](../../../apps/cli/README.md) 与 [`apps/web`](../../../apps/web/README.md)——两个真实入口的任务视图。

## Model Experience

### What the model sees

四个工具与它们的 JSON 结果。`job_start` 返回投影；`job_output` 不带 `offset` 时只返回游标之后的新输出（`from` / `nextOffset` / `lostBytes` / 可选的 `exitCode` 与 `detail`），带 `offset` 时重读保留输出；`job_kill` 返回结算状态。模型看不到 `job/start` / `job/end` 事件——它们不进模型历史。

### Token effect

每次读取只把新输出交给模型；输出环上限决定单次最多能读到多少，环淘汰的部分以 `lostBytes` 说明。JSON 包装每个任务投影约几十个 token。

### KV Cache effect

任务事件不改变请求前缀。`job_output` 的结果按普通工具结果追加，不改写历史。

## Known Limitations and Deferred Work

- **任务只在进程里。** 重启后注册表与输出环消失；`job/start` / `job/end` 留在会话记录里，成为只读历史（Web 任务页以 `live: false` 展示）。
- **teardown 的结算可能来不及落盘。** harness 释放时先 flush 会话文件、再让 fiber 级联卸载；运行中任务在卸载阶段才写 `job/end`，进程随即退出时这条事件可能丢失——缺失结算的记录保持 `unknown`，不推断、不重放。正常的运行时结算（任务先结束、进程后退出）会落盘。
- **没有会话内模型推送。** 完成通知是 `job/end` 事件与 `jobs/settled`；模型要拿输出仍需调用 `job_output`。
- **输出环是尽力预览，不是终端转录。** 超过上限的老字节会丢；`stdout` 与 `stderr` 在环里按到达顺序拼接，不区分通道。
- **进程树终止分平台。** Windows 用 `taskkill /T /F` 结束整棵树；其它平台只 kill 直接子进程，孙进程是否存活取决于 shell 实现。
- **没有 stdin、没有调度、没有跨进程控制。** 任务只进不出（单向）；独立 CLI 进程没有活体注册表，只能读历史，停止与实时输出要在 chat REPL 或 Web 宿主里做。
- **并发上限按 owner 硬拒绝。** 不排队、不抢占；达到上限时 `job_start` 报错并提示先等一个结束或 kill 它。
- **取消原因会与生产方结论拼接。** 两者都保留（例如 `cancelled by the user; stopped by signal SIGTERM`），不做归一化。

## Dev Note

任务存在，是因为有些命令很长，agent 不应该把整轮堵住。注册表是进程内实现，但生命周期事件是持久契约：`job/start` 只有 start、没有 end 的区间必须在读取方保留为不完整。`tests/jobs.spec.ts` 八条契约覆盖状态机、环与游标、owner 隔离、生命周期事件、并发上限、释放与失败关闭；`packages/host/api/tests/jobs-api.spec.ts` 三条契约覆盖 HTTP 列表/输出/kill 与 resume 历史。
