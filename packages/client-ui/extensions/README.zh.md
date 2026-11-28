---
description: "扩展视图：MCP 服务器、技能、钩子与自动化"
kind: "package-reference"
---

# @new-harness/client-ui-extensions

[English](README.md) | 中文

## Summary

`@new-harness/client-ui-extensions` 放 `ExtensionsView`：MCP 服务器、技能、钩子与自动化，以及 MCP 接入/日志弹窗。它导出 lazy 的 `ExtensionsView` 与 `extensions` 主区域行。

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
import { ExtensionsView, manifest } from '@new-harness/client-ui-extensions'

// manifest = { id: 'extensions', slot: 'stage', title: '扩展', component: ExtensionsView }
```

## Understand the implementation

视图在一个滚动容器里拼四段内容，弹窗来自 kit 的 `AddMcpModal` / `McpLogModal`。所有数据都从仓库读，这里不发请求。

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

- MCP 的写操作是仓库动作；后端没有路由时仓库报错，视图照实显示。
- 一行覆盖四类扩展，没有按段拆行。

## Dev Note

文件从 `apps/client/src/features/extensions` 原样搬来，改 import 路径，lazy 入口现在在 `src/index.ts`。
