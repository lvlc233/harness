---
description: "对话主区域：会话栏、消息流、输入框，以及工具/审批/提问/计划/产物卡片"
kind: "package-reference"
---

# @new-harness/client-ui-chat

[English](README.md) | 中文

## Summary

`@new-harness/client-ui-chat` 放默认的对话主区域：会话栏、消息流、输入框，以及工具、审批、提问、计划、产物卡片。它导出 `ChatView`（和以前一样静态引入）与 `chat` 主区域行。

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
import { ChatView, manifest } from '@new-harness/client-ui-chat'

// manifest = { id: 'chat', slot: 'stage', title: '对话', component: ChatView }
// ChatView 接收 { showDemoFeatures?: boolean }，宿主按主区域行透传。
```

## Understand the implementation

宿主把 `manifest` 收进 `DEFAULT_ROWS`，因此对话视图靠 `stage` slot 里的 `chat` 行选中。`showDemoFeatures` 通过 `UiSlot` 的 `rowProps` 传入；组件会忽略自己没声明的属性，所以同一组属性可以交给每个主区域行。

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

- 视图假定 zustand 仓库已经连上会话；连接与工作台逻辑归宿主。
- 没有后端时演示数据来自 `@new-harness/client-ui-core/seed`，那是 UI 兜底，不是假后端。

## Dev Note

文件从 `apps/client/src/features/chat` 原样搬来，只改 import 路径，另加新的 `src/index.ts` manifest；内部代码为视觉一致保持不动。
