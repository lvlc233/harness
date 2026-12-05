---
description: "右侧活动面板：活动、轨迹、文件、变更、上下文与子代理标签页"
kind: "package-reference"
---

# @new-harness/client-ui-inspector

[English](README.md) | 中文

## Summary

`@new-harness/client-ui-inspector` 放 `Inspector`，即右侧带活动、轨迹、文件、变更、上下文与子代理标签页的面板。它导出 `inspector` slot 里的 `activity` 行。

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
import { Inspector, manifest } from '@new-harness/client-ui-inspector'

// manifest = { id: 'inspector', slot: 'inspector', title: '活动面板', component: Inspector }
```

## Understand the implementation

开关条件仍归宿主（`inspectorOpen` 与工作台的 side 设置）；行只负责条件成立时渲染什么。标签页状态在 `Inspector` 内部自持。

「轨迹」页调用 `readHarnessTrace(session.id)` 读 `/api/trace`，按服务端 `turn → step → model/tool` 树展示：step 显示 phase/node/状态/耗时，model 与 tool 显示名称/耗时/状态，`attributes.error` 以错误条显示。选中任意一行在下方看服务端记录的事实（seq、起止、耗时、phase/node、模型/工具数、callId 与 attributes）。旧日志没有 `step/start` 时 phase/node 留空，不填默认值；`status: 'running'` 的 span 只显示开始时刻，不拿当前时间伪造耗时。加载/失败/空轨迹是三个真实状态，失败可重试；切换活动会话会取消旧请求并重新读取。纯逻辑在 [`src/trace.ts`](src/trace.ts)，由 `packages/client-ui/inspector/tests/trace.spec.ts` 覆盖。

`AgentTree` 刻意不依赖 Inspector 的标签页与 store：它接收 `/api/subagents` 的扁平列表（`{ childId, parentId, name, depth, preset? }`），用 `buildAgentTree()` 建树。根是 `parentId` 不在列表里的节点（顶层子代理指向主 agent，主 agent 不在列表里）；兄弟按 name、childId 排序；显示深度来自父链而不是声明值。结构异常会报告而不是丢掉：重复 `childId` 保留第一条，自指/父链成环在字典序最小的 id 处断开并给环上每个节点记一条 issue，父节点缺失时作为根并记 `orphan`，声明 `depth` 与父链推导不一致时记 `depth-mismatch` 并按推导值显示。只有严重问题（环/重复/自指/深度不一致）才展开「结构提示」；只有 orphan 的普通顶层树不弹提示，避免正常子代理看起来像报错。

视图是原生 `ul role="tree"`，每个节点一个 `li role="treeitem"`；有子节点的行有折叠按钮（`aria-expanded`，标签「展开/折叠 <name>」），可选中时 name 是按钮（`aria-pressed`），旁边是 preset chip、推导深度与截断的 childId（完整值留在 `title`）。窄面板横向滚动。空态显示「没有活跃子代理」。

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

- 一个 `inspector` slot 只放一个面板；多行会叠着渲染。
- 标签 id 固定为现有视图，不开放动态注册。
- 轨迹页只读 `/api/trace` 的落盘记录：进行中的 span 只显示开始时刻；没有任何 step/start 的旧会话只显示合成 turn/step，phase/node 保持缺失。
- `AgentTree` 只是展示列表：不轮询 `/api/subagents`、不选择会话、不停止子代理；加载、选中与刷新节奏由调用方负责。

## Dev Note

文件从 `apps/client/src/features/inspector` 原样搬来，只改 import 路径。
