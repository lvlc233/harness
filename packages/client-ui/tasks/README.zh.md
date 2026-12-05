---
description: "任务页：把持久任务（跨重启、有 attempt 历史）与后台进程（只在宿主进程内）当成两种对象分 tab 展示，接真实的 start/retry/cancel、输出与空/错态"
kind: "package-reference"
---

# @new-harness/client-ui-tasks

[English](README.md) | 中文

## Summary

`@new-harness/client-ui-tasks` 放 `TasksView`：任务页，因为展示两种不同对象而分成两个 tab。**持久任务**来自 `GET /api/tasks`（日志在 `<home>/tasks/tasks.jsonl`）：跨重启保留、带 attempt 历史，支持 `POST /api/tasks/<id>/start|retry|cancel`。**后台进程**来自 `GET /api/jobs`（实时注册表 + 从会话记录折叠出的历史行）：只在宿主进程内存在，重启后输出环丢失，只有 live 且运行中的进程能停止。两个列表都每 2 秒轮询。空态、加载中、读取失败与 `available: false` 都是真实状态——没有种子任务或演示自动化。它导出 lazy 的 `TasksView` 与 `tasks` 主区域行。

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
import { TasksView, manifest } from '@new-harness/client-ui-tasks'

// manifest = { id: 'tasks', slot: 'stage', title: '任务', component: TasksView }
```

## Understand the implementation

`TasksPanel` 是展示层：通过 props 接收两个列表、加载/错误状态、`tasksAvailable`、busy key 与回调，只保存 tab、展开的任务与输出弹窗。`TasksView` 是容器：持久任务走 `client-ui-core` 运行时（`listTasks`、`startTask`、`retryTask`、`cancelTask`），后台进程走 store（`refreshJobs`、`killJob`、`readJobOutput`），两个列表每 2 秒轮询一次，切换活跃会话也会重新拉取。

默认是持久任务 tab。每行展示标题、状态、类型、attempts、当前 job id，展开后显示指令、错误/结果与完整 attempt 历史。动作与后端的合法转移一致：`pending` 可启动/取消，`running` 可取消，`failed`/`interrupted`/`cancelled` 可重试，`completed` 没有动作。被拒绝的转移（409）就地显示并弹错误 toast，绝不变成成功提示。`available: false` 显示为“当前 harness 没有挂载持久任务库”，不是空列表。

后台进程 tab 保留原来的进程视图：状态、输出字节、启动时间与耗时、输出弹窗（`GET /api/jobs/<id>/output`，不消耗模型游标）、live 运行中进程的停止，以及 CSV 导出。只有历史行时展示会话记录里的生命周期事实与宿主给的 `unavailable` 原因，不伪造输出。

## Further Exploration

- [`apps/client` 行解析](../../../apps/client/src/ui/rows.ts)——默认行如何解析与覆盖。
- [`apps/client` App](../../../apps/client/src/app/App.tsx)——slot 在哪里渲染。
- [`@new-harness/client-ui-core`](../core/README.md)——共享状态与类型。
- [`@new-harness/host-api`](../../host/api/README.md)——`/api/tasks` 与 `/api/jobs` 的契约。
- [`@new-harness/tasks`](../../tasks/tasks/README.md)——任务日志与生命周期语义。

## Model Experience

### What the model sees

不看到。这个包只渲染浏览器界面，没有文本进入模型上下文。

### Token effect

无。

### KV Cache effect

无。

## Known Limitations and Deferred Work

- **轮询而不是推送。** 宿主没有会话级推送通道，两个列表每 2 秒拉一次；结算最多延迟一个轮询周期才显示。
- **没有创建任务的表单。** 任务由模型（`task_create`）或 API 创建；本页只操作已有行。
- **v1 持久任务只有 shell。** 页面按后端报告的 `kind` 展示，没有其它执行器。
- **历史进程没有输出。** 进程重启后输出环消失，弹窗如实显示 `unavailable`；只有生命周期事实保留在会话记录里。
- **停止别的 harness 拥有的进程是尽力而为。** 拥有它的 harness 已释放时，结局是 `interrupted` 而不是 `cancelled`。

## Dev Note

文件早先从 `apps/client/src/features/tasks` 搬来。F3 重命名了页面的对象模型：旧的单一“jobs”列表改成持久任务 tab + 后台进程 tab，因为把两者都叫“任务”会掩盖只有一种能跨重启这一事实。展示层被拆出来，让两种对象的契约可以在不依赖 store 与网络的情况下测试。
