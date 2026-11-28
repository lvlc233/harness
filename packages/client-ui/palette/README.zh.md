---
description: "命令面板：⌘K 打开，按关键词跳转视图、会话与命令"
kind: "package-reference"
---

# @new-harness/client-ui-palette

[English](README.md) | 中文

## Summary

`@new-harness/client-ui-palette` 放 `CommandPalette`：⌘K 打开、用来跳转视图/会话/命令的弹窗。它导出 lazy 的 `CommandPalette` 与 `palette` 浮层行。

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
import { CommandPalette, manifest } from '@new-harness/client-ui-palette'

// manifest = { id: 'palette', slot: 'overlay', title: '命令面板', component: CommandPalette }
```

## Understand the implementation

打开开关（`paletteOpen`）与 ⌘K 绑定仍在宿主，且只在默认布局下触发。面板 portal 到 `document.body`，条目从仓库里筛。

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

- 行被禁用后 ⌘K 仍会打开宿主状态，只是浮层不渲染，看起来像快捷键失灵。
- 条目由仓库推导，不能从覆盖文件配置。

## Dev Note

文件从 `apps/client/src/shell/overlays/CommandPalette.tsx` 原样搬来，改 import 路径，lazy 入口现在在 `src/index.ts`。
