---
description: "用量视图：token 用量、模型分布与成本概览"
kind: "package-reference"
---

# @new-harness/client-ui-insights

[English](README.md) | 中文

## Summary

`@new-harness/client-ui-insights` 放 `InsightsView`：当前会话的真实 token 用量与成本，按模型拆分并带一行合计。它导出 lazy 的 `InsightsView` 与 `insights` 主区域行。页头同时显示会话的模式 id；用量从不按节点或阶段分组——模式没有拓扑。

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
import { InsightsView, manifest } from '@new-harness/client-ui-insights'

// manifest = { id: 'insights', slot: 'stage', title: '用量', component: InsightsView }
```

## Understand the implementation

和其它主区域视图一样是 lazy 行；active 会话变化或点刷新时调用 `readUsage()`（`GET /api/usage`），载荷到达前显示真实 loading，请求失败就地显示错误，会话没有带 usage 的模型调用时显示空态。有数据时渲染总量与按模型表（带合计行）。没有价格表就不报金额：只显示 token 与 `unknownCalls` chip，不猜。格式化来自 `@new-harness/client-ui-core/format`。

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

- 数据只来自 active 会话的 `GET /api/usage`，没有跨会话聚合。
- 图表是 HTML 条块，不是图表库。

## Dev Note

文件从 `apps/client/src/features/insights` 原样搬来，改 import 路径，lazy 入口现在在 `src/index.ts`。
