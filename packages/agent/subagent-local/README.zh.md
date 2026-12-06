---
description: "本地 subagent provider：为一次委派创建独立 record、嵌在父 agent 域下的子 agent 与 loop 绑定。"
kind: "package-reference"
---

# @new-harness/subagent-local

[English](README.md) | 中文

## Summary

`@new-harness/subagent-local` 实现 `SubagentProvider`：创建一个子 agent，给它独立 record、以父 agent 作为 `parent`，并沿用同一模型 route，同时按模式 id 解析出 **Agent 模式**（请求的 `mode` 或 provider 的 `defaultMode`，经 `@new-harness/mode` 按 home 解析；没有 id 时用内置 `react`），把模式及其 `prompt` 交给 loop 绑定；未知 id 让这次委派失败而不是回落。agent 注册表把子 agent 的域嵌在父 agent 的域下并连上归属边，因此子 agent 的工具面沿域链解析：能看到全局层与父域的工具，而声明在子域里的工具只对它自己可见。结果取最后一条 assistant 文本。存在 `sessionPersistence` 时，子会话写入 JSONL，标题为 `subagent <label>`，并写入解析出的模式 id；flush 后从内存移除 record，文件保留。

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations](#known-limitations)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

```text
import { SubagentRuntime } from '@new-harness/subagent'
import { LocalSubagentProvider } from '@new-harness/subagent-local'

const subagents = new SubagentRuntime(ctx)
subagents.registerProvider(new LocalSubagentProvider(ctx, {
  route,
  home,
  root: cwd,
  defaultMode: 'react', // 可选；请求里的 `mode` 优先于它
}))
```

`base` 在 `subagents` 不为 `false` 时自动挂载。

## Understand the implementation

`start` 在挂载了 `sessionPersistence` 时打开子会话（否则 spawn 一条内存 record），用 `agents.create({ parent: request.parent })` 创建子 agent——注册表把子域嵌进父域并连上归属边——再带上 `{ mode, systemPrompt: mode.prompt }` 的 loop 绑定，发送 prompt，等 idle。结果 resolve `{ childId, sessionId?, content }`；子 agent 的 dispose 钩子会 flush 持久化并从内存移除 record。子 agent 使用 provider 的 route。`run.send` 追加一轮并返回同样形状的结果。

## Further Exploration

- [`@new-harness/subagent`](../subagent/README.md)——运行时与 activation 树。
- [`@new-harness/tool-subagent`](../tool-subagent/README.md)——`delegate` 工具。
- [`@new-harness/tools`](../../core/tools/README.md)——工具注册表与它的域层。

## Model Experience

### What the model sees

父 agent 调 `delegate { prompt }`；子 agent 跑一轮普通 loop，工具返回最终文本。子 agent 看到与父相同的全局层与父域工具 schema（受模式组织方式约束，`chat` 不声明工具）。

### Token effect

委派 prompt 加子 agent 整轮都会计入 usage；父只收到最终文本。

### KV Cache effect

无；子 agent 有独立 record 与请求。

## Known Limitations

- **父会话链接由调用方给出。** 只有请求带 `parentSessionId` 时子会话 meta 才记录 `parent`；`delegate` 会传父 agent 的 `sessionId`。
- **只继承工具。** 本 provider 不注册子 agent 专属工具；子 agent 沿域链解析全局层与父域的工具。
- **多轮是显式的。** provider 返回 `send`；用 `activation.sendAndWait` 或 `subagent_send` 继续，`subagent_stop` 释放。
- **结果不流式。** 父等最终文本。
- **team 工具不在这里。** 它在 `@new-harness/tool-team`；本 provider 只负责创建、续轮与释放一个子 agent。

## Dev Note

provider 刻意很小：运行时拥有树，这个类只负责“怎么造一个本地 child”。远程或 SDK provider 可以替换它，`delegate` 不用改。
