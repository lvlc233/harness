---
description: "任务队列视图：任务分组、状态与导出"
kind: "package-reference"
---

# @new-harness/client-ui-tasks

[English](README.md) | 中文

## Summary

`@new-harness/client-ui-tasks` 放 `TasksView`：任务分组、状态标记、进度与导出操作。它导出 lazy 的 `TasksView` 与 `tasks` 主区域行。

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

## Further Exploration

- [`apps/client` 行解析](../../../apps/client/src/ui/rows.ts)——默认行如何解析与覆盖。
- [`apps/client` App](../../../apps/client/src/app/App.tsx)——slot 在哪里渲染。
- [`@new-harness/client-ui-core`](../core/README.md)——共享状态与类型。

## Model Experience

### What the model sees

不看到。这个包只渲染浏览器界面，没有文本进入模型上下文。

### Token effect

无。

### KV Cache effect

无。

## Known Limitations and Deferred Work

- **只有演示数据。** 任务列表来自客户端 seed；这个视图不请求后端，行是只读的（标题标了 `DEMO`）。
- 导出走下载工具写文本文件，不上传。

## Dev Note

文件从 `apps/client/src/features/tasks` 原样搬来，改 import 路径，lazy 入口现在在 `src/index.ts`。
