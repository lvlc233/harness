---
description: "设置浮层：常规、外观、模型、构成模式、权限、快捷键与数据"
kind: "package-reference"
---

# @new-harness/client-ui-settings

[English](README.md) | 中文

## Summary

`@new-harness/client-ui-settings` 放 `SettingsModal`：常规、外观、模型目录、构成模式、权限、快捷键与数据标签页组成的 portal 弹窗。它导出 lazy 的 `SettingsModal` 与 `settings` 浮层行。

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
import { SettingsModal, manifest } from '@new-harness/client-ui-settings'

// manifest = { id: 'settings', slot: 'overlay', title: '设置', component: SettingsModal }
```

## Understand the implementation

打开条件仍归宿主（`settingsOpen`），行只决定条件成立时渲染什么。弹窗 portal 到 `document.body`，DOM 位置与行放在哪无关。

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

- 只做浮层：绕过宿主条件直接渲染会一直开着。
- 设置读写走仓库；还没有服务端设置路由。

## Dev Note

文件从 `apps/client/src/shell/overlays/SettingsModal.tsx` 原样搬来，改 import 路径，lazy 入口现在在 `src/index.ts`。
