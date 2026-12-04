---
description: "终端面板：底部浮层里的一行行终端输出"
kind: "package-reference"
---

# @new-harness/client-ui-terminal

[English](README.md) | 中文

## Summary

`@new-harness/client-ui-terminal` 放 `TerminalPanel`：底部浮层。当前版本渲染“终端未接入”的空态——没有 shell 通道——并导出 lazy 的 `TerminalPanel` 与 `terminal` 浮层行。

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
import { TerminalPanel, manifest } from '@new-harness/client-ui-terminal'

// manifest = { id: 'terminal', slot: 'overlay', title: '终端', component: TerminalPanel }
```

## Understand the implementation

工作台条件（`bottom === 'terminal'`）与打开开关（`terminalOpen`）仍在宿主。要在不改宿主的前提下移除面板，就在 `ui.rows.json` 里禁用 `terminal` 行。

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

- **没有 shell 通道。** 面板不执行命令，也没有 store 连接；它渲染“终端未接入”的空态。
- 键盘开关是宿主逻辑，行被禁用后仍然生效。

## Dev Note

文件从 `apps/client/src/shell/overlays/TerminalPanel.tsx` 原样搬来，改 import 路径，lazy 入口现在在 `src/index.ts`。
