---
description: "任务页：当前会话可见的后台任务列表、真实状态与输出弹窗、停止操作与 CSV 导出。"
kind: "package-reference"
---

# @new-harness/client-ui-tasks

[English](README.md) | 中文

## Summary

`@new-harness/client-ui-tasks` 放 `TasksView`：当前会话可见的后台任务列表。数据只来自 `GET /api/jobs`（实时行 + 会话记录折叠出的历史行），页面每 2 秒刷新；每行显示状态、输出字节数、启动时间与耗时，运行中的任务可以打开输出弹窗（`GET /api/jobs/<id>/output`，不消耗模型游标）或停止。空态、加载失败与历史缺失结算（`unknown`）都是真实状态，没有种子任务或演示自动化。它导出 lazy 的 `TasksView` 与 `tasks` 主区域行。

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

lazy 包装让视图留在自己的 chunk 里，宿主在主区域行外面套 Suspense。覆盖文件靠 `tasks` 这个行 id 换组件或禁用。

页面只读 store：`jobs`、`jobsError`、`jobsLoaded` 与 `refreshJobs()` / `killJob()` / `readJobOutput()` 都来自 `client-ui-core` 的 store，数据来自三个 `/api/jobs*` 端点。挂载时拉一次并按 2 秒轮询（`setInterval`，卸载时清除）；切换活跃会话会重新拉取。指标卡（运行中 / 已完成 / 失败停止 / 输出字节）来自真实任务行；CSV 导出写的是页面当前数据，不上传。

输出弹窗按需请求 `readJobOutput(id, 0)`：实时任务显示保留输出并说明被淘汰的字节数；历史任务拿不到输出环时显示宿主给的 `unavailable` 原因，而不是假内容。

## Further Exploration

- [`apps/client` 行解析](../../../apps/client/src/ui/rows.ts)——默认行如何解析与覆盖。
- [`apps/client` App](../../../apps/client/src/app/App.tsx)——slot 在哪里渲染。
- [`@new-harness/client-ui-core`](../core/README.md)——共享状态与类型。
- [`@new-harness/host-api`](../../host/api/README.md)——`/api/jobs` 的契约。

## Model Experience

### What the model sees

不看到。这个包只渲染浏览器界面，没有文本进入模型上下文。

### Token effect

无。

### KV Cache effect

无。

## Known Limitations and Deferred Work

- **轮询而不是推送。** 宿主没有会话级推送通道，页面每 2 秒拉一次 `/api/jobs`；任务结算最多延迟一个轮询周期才显示。
- **历史任务没有输出。** 进程重启后输出环消失，弹窗如实显示 `unavailable`；只有生命周期事实保留在会话记录里。
- **只能停止运行中的任务。** 历史行没有停止按钮；停止失败会退回刷新并把宿主错误显示成 toast。
- 导出走下载工具写文本文件，不上传。

## Dev Note

文件从 `apps/client/src/features/tasks` 原样搬来，改 import 路径，lazy 入口现在在 `src/index.ts`。A4 把演示任务与子智能体/自动化两个演示页签删掉，只保留接真实 `/api/jobs` 的任务页。
