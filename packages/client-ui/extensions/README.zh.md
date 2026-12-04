---
description: "插件管理视图：列出已加载插件，支持重载/禁用/启用"
kind: "package-reference"
---

# @new-harness/client-ui-extensions

[English](README.md) | 中文

## Summary

`@new-harness/client-ui-extensions` 放 `ExtensionsView`：已加载插件及其重载/禁用/启用动作，数据来自 `GET /api/plugins` 与插件动作路由。它导出 lazy 的 `ExtensionsView` 与 `extensions` 主区域行。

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

视图挂载时调用 `listPlugins()`，每个插件一张卡：名称、版本、状态与错误。重载/禁用/启用调用对应的宿主动作，然后重新拉列表；失败就地显示，不静默吞掉。这个视图里没有演示数据。

## Further Exploration

- [`apps/client` 行解析](../../../apps/client/src/ui/rows.ts)——默认行如何解析与覆盖。
- [`apps/client` App](../../../apps/client/src/app/App.tsx)——slot 在哪里渲染。
- [`@new-harness/client-ui-core`](../core/README.md)——共享状态与运行时调用。

## Model Experience

### What the model sees

无。本包只渲染浏览器 UI，不把任何文本送进模型上下文。

### Token effect

无。

### KV Cache effect

无。

## Known Limitations and Deferred Work

- **没有安装 UI。** 插件是宿主启动时从 `<home>/plugins/` 加载的文件；这个视图只管理已加载的集合。
- **插件是本地受信代码。** 没有沙箱；禁用只阻止后续重载，不回滚已经生效的副作用。

## Dev Note

原先是 MCP/技能/钩子三个 tab 的演示页；这些 tab 与对应 seed 状态已删除，剩下的是真实插件面。
