---
description: "对话主区域：会话栏、消息流、输入框，以及工具/审批/提问/计划/产物卡片"
kind: "package-reference"
---

# @new-harness/client-ui-chat

[English](README.md) | 中文

## Summary

`@new-harness/client-ui-chat` 放默认的对话主区域：会话栏、消息流、输入框，以及工具、审批、提问、计划、产物卡片。它导出 `ChatView`（和以前一样静态引入）与 `chat` 主区域行。输入框旁的模型与推理强度控件是启用的：选择会写成会话级模型选择（`POST /api/session/model`），从下一次模型请求生效；审批策略控件仍未接后端，保持隐藏。输入框还识别 `/plan` 前缀：`/plan`、`/plan off` 切换计划而不发给模型，`/plan <message>` 先切到计划再发送正文。Agent 模式以会话 id chip 显示在会话栏与聊天头部；新建会话按钮带模式菜单，hero 首屏也能在首条消息前选模式——模式没有拓扑，所以不显示节点或阶段。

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
import { ChatView, manifest } from '@new-harness/client-ui-chat'

// manifest = { id: 'chat', slot: 'stage', title: '对话', component: ChatView }
// ChatView 接收 { showDemoFeatures?: boolean }，宿主按主区域行透传。
```

## Understand the implementation

宿主把 `manifest` 收进 `DEFAULT_ROWS`，因此对话视图靠 `stage` slot 里的 `chat` 行选中。`showDemoFeatures` 通过 `UiSlot` 的 `rowProps` 传入；组件会忽略自己没声明的属性，所以同一组属性可以交给每个主区域行。

`Composer` 的模型与强度两个按钮读 store 的 `session.model` / `session.effort`（hero 首屏读 `draftModel` / `draftEffort`），点击分别调用 `setModel()` / `setEffort()`：有 active 会话时先本地更新再 `POST /api/session/model`，失败回滚并提示；hero 首屏只记住草稿，首条消息建会话后由 store 把草稿写成会话选择。菜单底部说明「切换后从下一次请求生效」。审批策略按钮所在容器仍是 `display: none`，因为它没有后端契约。

计划在输入框这一层是「命令 + 提示」：提交内容由 store 的 `sendMessage()` 先识别 `/plan` 前缀，`Composer` 不把命令当消息发出去；计划激活时（会话的 `planning` 或 hero 草稿 `draftPlan`）输入框上方显示一条提示条（`.composer-alert[data-plan]`），提示 `/plan off` 怎么退出。`exit_plan` 的评审与命令审批共用 `ApprovalCard`：`approval.toolKind === 'plan'` 时卡片用「计划评审」文案，计划原文显示在原来的命令区域，按钮是「拒绝执行 / 批准并执行」。

模式选择只在建会话时发生：`ChatSessions` 新建按钮旁的下拉列出 `store.modes`，调用 `createSession(undefined, id)`；hero 首屏的模式 pill 改 `draftMode`。首条消息建会话时 store 用 `{ mode }` 调 `POST /api/session` 并把返回 id 记到会话上。已有会话的 `session.mode` 只读展示，因为宿主没有运行时切换模式的路由；`ChatView` 与会话行只显示 id，不显示节点或阶段。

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

- 视图假定 zustand 仓库已经连上会话；连接与工作台逻辑归宿主。
- 没有后端时演示数据来自 `@new-harness/client-ui-core/seed`，那是 UI 兜底，不是假后端。
- 模型/强度控件只切会话级选择；审批策略仍未接入后端，按钮保持隐藏。推理强度固定三档（低/中/高），不按模型 `reasoningEfforts` 元数据收窄。
- 计划评审卡只能批准或拒绝；「继续计划并附反馈」还没有输入框。`/plan` 的识别在 store 里做，`Composer` 只负责显示状态提示。

## Dev Note

文件从 `apps/client/src/features/chat` 原样搬来，只改 import 路径，另加新的 `src/index.ts` manifest；内部代码为视觉一致保持不动。
