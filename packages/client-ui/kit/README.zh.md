---
description: "小型 UI 原语：弹窗、确认框、Logo、MCP 接入弹窗与 MCP 日志弹窗"
kind: "package-reference"
---

# @new-harness/client-ui-kit

[English](README.md) | 中文

## Summary

`@new-harness/client-ui-kit` 放依赖很轻的原语，其它 UI 包都通过它们渲染：`Modal`（portal + Escape/遮罩关闭、`hasOpenModal()`）、`ConfirmDialog`、`Logo`（含 `Menu` / `MenuItem`）、`AddMcpModal` 与 `McpLogModal`。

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
import { Modal } from '@new-harness/client-ui-kit/Modal'
import { ConfirmDialog } from '@new-harness/client-ui-kit/ConfirmDialog'
import { Logo, Menu, MenuItem } from '@new-harness/client-ui-kit/Logo'
```

子路径：`./Modal`、`./ConfirmDialog`、`./Logo`、`./AddMcpModal`、`./McpLogModal`；`.` 汇总导出它们。

## Understand the implementation

这些都是没有页面级状态的展示件。`Modal` 用 portal 挂到 `document.body`，维护模块级的打开计数给 `hasOpenModal()` 用（宿主的 Escape 处理依赖它），点遮罩或按 Escape 关闭。其余组件建立在它之上。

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

- 样式在 `apps/client/src/styles`，改外观在那里改，不在这个包。
- 没有 headless API：调用方拿到的是渲染好的弹窗和回调，不是 render prop。
- `Logo` 的 `Menu` 是轻量下拉，不是带键盘 type-ahead 的完整菜单。

## Dev Note

文件从 `apps/client/src/shared/ui` 原样搬来，只改 import 路径。
