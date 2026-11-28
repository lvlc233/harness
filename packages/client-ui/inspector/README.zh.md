---
description: "右侧活动面板：活动、文件、变更、上下文四个标签页"
kind: "package-reference"
---

# @new-harness/client-ui-inspector

[English](README.md) | 中文

## Summary

`@new-harness/client-ui-inspector` 放 `Inspector`，即右侧带活动、文件、变更、上下文四个标签页的面板。它导出 `inspector` slot 里的 `activity` 行。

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
import { Inspector, manifest } from '@new-harness/client-ui-inspector'

// manifest = { id: 'inspector', slot: 'inspector', title: '活动面板', component: Inspector }
```

## Understand the implementation

开关条件仍归宿主（`inspectorOpen` 与工作台的 side 设置）；行只负责条件成立时渲染什么。标签页状态在 `Inspector` 内部自持。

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

- 一个 `inspector` slot 只放一个面板；多行会叠着渲染。
- 标签 id 固定为现有四个视图。

## Dev Note

文件从 `apps/client/src/features/inspector` 原样搬来，只改 import 路径。
