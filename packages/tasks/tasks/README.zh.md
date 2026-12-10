---
description: "跨重启的持久任务库：<home>/tasks 下的 ctx.tasks journal，pending/running/completed/failed/interrupted/cancelled 记录与 attempt 历史，经 ctx.jobs 执行，以及 task_create/task_list/task_start/task_retry/task_cancel 工具、/api/tasks 路由与 CLI tasks 命令。"
kind: "package-reference"
---

# @new-harness/tasks

[English](README.md) | 中文

## Summary

`@new-harness/tasks` 提供 `ctx.tasks`：一个持久任务库，存在 `<home>/tasks/tasks.jsonl`。一条任务有 id、kind（当前只有 `shell`）、一行标题、要执行的指令、状态（`pending` / `running` / `completed` / `failed` / `interrupted` / `cancelled`）、`attempts` 计数、完整的 attempt 历史、owner 会话、时间戳，以及最后的 error / result 摘要。持久 task 是产品对象，job 只是它的一次 attempt，`/api/jobs` 是同一条执行在 attempt 级的视图。创建写入 `pending`；`task_start` 经现有 `ctx.jobs` 执行并记下 job id；job 结算回写 `completed` / `failed`；进程重启把仍为 `running` 的任务标成 `interrupted` 并写明原因，**绝不自动重跑**；只有 `task_retry` 才开新 attempt（`attempts + 1`），旧记录保留。同一个库经五个模型工具、`/api/tasks` HTTP 路由与只读的 CLI `tasks` 命令可达。**工具路径**在 start/retry 之前会走 `ctx.approval`（与 `job_start` 同语义：没有 provider 就是拒绝）；HTTP 的 `start`/`retry` 是用户显式操作，不再重复询问。

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations](#known-limitations)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

一行挂载整个库：注册 `ctx.tasks` 并声明五个工具。执行需要 `ctx.jobs`（`jobs` 之后的行）与 `ctx.shell`（`shell-provider` 行）；没有 jobs 时 `start` 明确报错，没有 shell 时 attempt 以 failed 结算，不会裸跑。

```text
import { mountTaskTools } from '@new-harness/tasks'

const dispose = await mountTaskTools(ctx, { home: '<home>', cwd: '<cwd>' })
```

服务是编程接口；`owner` 是调用方会话 id，隔离规则与 jobs 相同（有主任务对其他会话不可见，无主任务对所有人可见）：

```text
const task = await ctx.tasks.create({ title: 'say done', instruction: 'echo done', owner: sessionId })
await ctx.tasks.start(task.id, sessionId)             // pending -> running，提交一个 job
const current = await ctx.tasks.get(task.id, sessionId)
await ctx.tasks.retry(task.id, sessionId)             // failed/interrupted/cancelled -> running，attempts + 1
await ctx.tasks.cancel(task.id, sessionId)            // pending -> cancelled；running -> jobs.kill
const visible = await ctx.tasks.list(sessionId)
const loaded = ctx.tasks.listLoaded(sessionId)        // 同步快照；mountTaskTools() 已等过 ready()
```

模型工具（名字稳定）：

| 工具 | 输入 | 含义 |
|---|---|---|
| `task_create` | `{ title, instruction, kind? }` | 写一条属于调用会话的 `pending` 任务 |
| `task_list` | `{}` | 列出可见任务，更新时间从新到旧 |
| `task_start` | `{ id }` | 先审批，再把 pending 任务交给 `ctx.jobs`，返回 `running`；拒绝时保持 `pending` |
| `task_retry` | `{ id }` | 先审批，再对 failed/interrupted/cancelled 任务开新 attempt，`attempts + 1` |
| `task_cancel` | `{ id }` | 取消 pending 任务，或经 jobs 停掉 running 任务 |

HTTP（`@new-harness/host-api`）：

| 路由 | body | 响应 |
|---|---|---|
| `GET /api/tasks` | — | 当前/指定会话可见的 `{ schemaVersion, available, tasks }` |
| `POST /api/tasks` | `{ title, instruction, kind? }` | `{ task }`，`pending` |
| `POST /api/tasks/:id/start` | — | `{ task }`，`running`；非法转换 409，未知 404 |
| `POST /api/tasks/:id/retry` | — | `{ task }`，`attempts + 1` |
| `POST /api/tasks/:id/cancel` | — | `{ task }`，`cancelled` |

CLI：`new-harness tasks [<id>] [--session <id>] [--json] [--home] [--profile]` 直接读 journal，打印列表、单任务历史或 JSON。它是只读的：独立进程没有活体 jobs 注册表，start/retry/cancel 留在工具/API。

## Understand the implementation

journal 是 append-only 的：每行 `{ type, at, task }`，`task` 是这次转换之后的**完整**快照。`type` 是 `task/created`、`task/started`、`task/retried`、`task/finished`、`task/interrupted`、`task/cancelled` 之一。读取时重放文件、同 id 保留最后一条快照，所以状态永远是最新的持久事实；坏行带文件与行号抛出，不跳过；journal 写失败会让操作失败，而不是只留内存状态。只有当前这一个格式版本：读不了或坏掉的 journal 直接失败，没有旧格式迁移或重新解释。

每次写转换都先拿 journal 的跨进程锁（`tasks.jsonl.lock`），把磁盘上的最新快照合并进内存，再追加自己这一行。所以两个进程不会拿旧内存覆盖对方的转换，也不会基于陈旧快照做决定。活着的进程在 `<home>/tasks/owners/<pid>.json` 里登记；只有同 home 没有别的活进程时才做重启中断判定，因此第二个进程（例如 Web 宿主 + CLI）不会把第一个进程正在跑的 attempt 标成 `interrupted`。中断判定还会跳过仍有本地 runner 的任务，正在落盘的结算不会被当成崩溃残留。

重启安全在加载时完成。一个进程里某个 home 的第一个 `TaskService` 读 journal；在没有活 peer 时，把所有 `running` 任务改写成 `interrupted`，原因 `process restarted before the job finished; not retried`（running 的 attempt 补 `endedAt`），并把这次转换追加进 journal，让下一个进程看到同一事实；这一趟不提交任何 job。同一进程内共享同一 home 的所有 harness 复用一个 store（模块级 map + 引用计数），所以 Web 宿主同时打开多个会话 harness 时不会把别的会话正在跑的任务误判为中断；该 home 最后一个 harness 释放时 store 才移除，同时撤掉本进程的存活标记。

`start` 与 `retry` 共用一条路径：在 journal 锁内校验状态与 owner，工具路径审批之后再调 `jobs.start({ kind: 'shell', label, owner, tool, run })`，然后再次持锁，重新确认任务没有被别处改过，才追加带 attempt 记录与 job id 的 `running` 快照。记录只在拿到 job id 之后写，所以 job 不会比 journal 活得更久：第二次校验失败或写入抛错时，刚起的 job 会被停掉，任务保持原状态。生产方把 instruction 交给 `ctx.shell.run({ command, cwd, signal, agent })`，所以沙箱照常生效（没有 shell provider 的 profile 会以 failed 结算）；job 输出进入它的输出环，最后 500 字符成为任务的结果摘要。结算经 `jobs/settled` 事件到达：`completed` 变 `completed`，`failed` 变 `failed`，`killed` 在「这次就是被取消的任务」时变 `cancelled`，否则变 `interrupted`。如果 job 在映射建立前就结算，会先停在一张 early-settlement 小表里，等映射一建立立刻应用——非常快的命令不会把任务卡在 `running`。同一任务的终态写入是串行的，已经到终态的结算会被忽略。

`cancel` 分两种状态：`pending` 任务直接变 `cancelled`，从不创建 job；`running` 任务走 `jobs.kill()`，让生产方 abort 它的 `AbortSignal` 并等结算。如果这个 attempt 属于另一个进程，本进程没有它的 runner，`cancel` 会明确报错，而不是假装能停、也不是把它错标成 `interrupted`。一个 harness 释放时，它仍拥有的 job 对应的任务会在 jobs 行拆掉进程之前标成 `interrupted`（`harness disposed before the task finished; not retried`），journal 不会声称工作在该进程消失后还在继续。

## Further Exploration

- [`@new-harness/jobs`](../../jobs/jobs/README.md) —— 任务真正的执行注册表；本包从不改它内部。
- [`@new-harness/host-api`](../../host/api/README.md) —— `/api/tasks` 路由与 owner/会话解析。
- [`@new-harness/bundle-tools`](../../bundle/tools/README.md) —— 默认组合里挂载本包的那一行。

## Model Experience

### What the model sees

`task_create` 返回完整任务 JSON；`task_list` 每个可见任务一行（`<id>  <status>  kind=…  attempts=…  updated=…  <title>`）；`task_start` / `task_retry` / `task_cancel` 在转换后返回完整任务 JSON。running 任务立即返回——模型用 `task_list` 轮询，而不是阻塞等待，与 `job_start` 一致。instruction 文本与结果摘要来自模型/命令本身，从不注入系统提示词。

### Token effect

一条列表项是一行短文本；一个完整任务是几百字节加上 instruction。正常请求路径没有新增内容：只有模型调用这些工具时才有输出，任务状态从不注入提示词。

### KV Cache effect

无。任务状态不进入提示词前缀，因此不会移动缓存边界。

## Known Limitations

- **当前只有 `shell` 任务。** `kind` 会校验，没有其它执行器、调度、依赖、优先级或分发器。
- **工具启动需要审批 provider。** `task_start` / `task_retry` 在创建 job 之前调 `ctx.approval.decide({ kind: 'command', command: instruction, cwd, tool })`；没有 provider 时失败关闭（`no approval provider mounted; task stays pending`），拒绝时任务保持 `pending`、不创建 job、无副作用。HTTP 的 `start`/`retry` 是用户显式操作，不重复询问，所以把 API 暴露给不可信调用方的部署仍需自己的鉴权。执行走 `ctx.shell`，沙箱始终生效。
- **跨 harness 取消限同一进程。** 共享 store 能看到任务与同进程任一 harness 的 runner，但 `jobs.kill` 只在那个 harness 活着时有效。属于另一个**进程**的 attempt 在本进程取消不了：`cancel` 明确报 `running in another process`，不改记录。
- **重启检测按「每个活进程一个存活标记」。** 同 home 没有别的活进程时，`running` 快照被当成崩溃残留改写成 `interrupted`。不检测 PID 复用：残留标记里的 PID 恰好属于一个无关的活进程时，这一趟会推迟。
- **读不合并 journal。** `list` / `get` 直接答进程内的 store；别的进程在同一 home 上做的转换，要等这个 store 下一次写才可见。CLI 的 `tasks` 命令与 `readTaskJournal()` 直接读文件，永远是最新的。
- **每次写都重读 journal。** 合并最新快照的耗时与 journal 大小成正比；journal 很小（每次转换一行），但从不变紧凑。
- **结果只保留 500 字符尾部。** job 输出环里还有更多，job 存在时可通过 `/api/jobs/:id/output` 读全文；任务记录只留摘要。
- **CLI 命令不能改状态。** start/retry/cancel 需要活体 jobs 注册表；只读命令是刻意设计。
- **释放 harness 会中断 running 任务。** 正常关闭不会让任务在后台继续存活（进程要没了）；这里如实记录，而不是假装完成。

## Dev Note

本包刻意只拥有「持久化 + 生命周期」：不复制 jobs 注册表、不自己 spawn 进程、不格式化命令输出。将来若需要别的执行器，加一层 kind → producer 映射，而不是把 sandbox/subprocess 代码搬进来。
