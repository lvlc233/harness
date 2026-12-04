---
description: "前端共享底座：状态仓库、类型、格式化、平台差异、高亮注册、工作台定义与会话/运行时适配"
kind: "package-reference"
---

# @new-harness/client-ui-core

[English](README.md) | 中文

## Summary

`@new-harness/client-ui-core` 放所有 UI 包共用的底座：zustand 状态仓库（`useUIStore`）、线上协议类型、格式化函数、平台快捷键文案、highlight.js 注册、工作台定义、会话/运行适配器与演示种子数据。它不渲染任何界面。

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
import { useUIStore } from '@new-harness/client-ui-core/store'
import { cn, relativeTime } from '@new-harness/client-ui-core/format'
import { modKey } from '@new-harness/client-ui-core/platform'

const view = useUIStore((state) => state.view)
```

子路径：`./store`、`./types`、`./format`、`./platform`、`./highlight`、`./workbench`、`./harness-session`、`./harness-runtime`、`./attachments`、`./seed`；`.` 汇总导出它们。

## Understand the implementation

这些文件从 `apps/client/src/shared` 与 `apps/client/src/demo` 原样搬来，只改了 import 路径。store 持有全部客户端状态，通过 `harness-runtime` / `harness-session` 与宿主通信，这两个模块是 `fetch` 与 SSE 数据上的纯适配器。类型是照着线上协议手写的，服务端载荷变了要先改这里。`attachments` 放 composer 附件与历史 blocks 的纯函数；`harness-runtime` 负责把图片上传到 `POST /api/attachments`，并把内容寻址引用换成缓存的 blob URL 供 `<img>` 使用（图片请求带不上 Bearer 头）。

会话级模型选择也走 `harness-runtime`：`selectHarnessModel(sessionId, { provider, model, reasoningEffort? })` 先确保会话已打开，再 `POST /api/session/model`；`/api/models` 的 `selection` 与 `/api/sessions` 每行的 `provider`/`model`/`reasoningEffort` 是同一份选择。store 的 `setModel()` / `setEffort()` 先本地更新让菜单立刻生效，再发请求，失败时回滚并弹错误提示；hero 首屏没有会话时只记草稿，首条消息建会话后由 store 把草稿写成会话选择。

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

- 没有 React 组件：这个包只有状态、类型与纯函数。
- 类型手写对齐线上协议，没有从服务端生成。
- 只有选中的工作台 id 会持久化（localStorage），仓库其余部分在内存里。
- `ModelInfo` 只带展示用字段，没有模型的 `reasoningEfforts` 元数据；推理强度选项由 `Composer` 固定三档。

## Dev Note

文件从 `apps/client/src/shared` 与 `apps/client/src/demo/seed.ts` 原样搬来，只改模块说明符；组件代码刻意不动，页面视觉一致才是验收标准。
