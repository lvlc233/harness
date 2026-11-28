---
description: "窗口骨架：左侧栏、顶栏、状态栏、通知气泡与瞬时提示"
kind: "package-reference"
---

# @new-harness/client-ui-shell

[English](README.md) | 中文

## Summary

`@new-harness/client-ui-shell` 放页面骨架：左侧 `Rail`、`TopBar`（含工作台切换的插槽）、`StatusBar`、`ToastStack` 与 `NotificationsPopover`。宿主静态引入它们，它们不是行装配的对象——禁用其中一个会破坏布局骨架。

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
import { Rail, StatusBar, ToastStack, TopBar } from '@new-harness/client-ui-shell'
```

## Understand the implementation

这些组件直接读 zustand 仓库（`useUIStore`），只从宿主接收少量开关（`showDefaultViews`、`sidePanel`、`showTerminal`）。它们渲染的是 CSS 期望的固定网格列，所以留在行层之外。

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

- 不可覆盖：行层只覆盖内容区，骨架不参与。
- `TopBar` 的工作台控件通过 children 传入；要挪这块 UI 属于宿主改动，不是包选项。

## Dev Note

文件从 `apps/client/src/shell` 原样搬来，只改 import 路径；这些组件从不作为装配行，所以没有 manifest。
