---
description: "从会话 record 事件投影 turn → step → model/tool 的 span 树；容忍未闭合 span、缺 callId 与没有生命周期事件的老日志。"
kind: "package-reference"
---

# @new-harness/session-trace

[English](README.md) | 中文

## Summary

`@new-harness/session-trace` 把已保存会话的 record 事件投影成一棵 span 树：每个 turn 一个 `TurnTrace`，每步一个 `StepTrace`，其下挂 `model` 与 `tool` span。每个 span 带起止 seq、起止时间、时长与状态（`ok`、`error`、`cancelled`、`running`），所以崩溃、取消、限步失败的会话也能得到一棵可用的树。每一步还带它所属的构成节点——`phase`（`think`/`react`/`gate`）与 `node`（骨架节点 id）——取自 `step/start`；从没写过这两个字段的日志就是没有节点信息。它经 `readSessionEvents()` 读文件，不挂 record 服务；没有生命周期事件的日志退化成按 `user/message` 分轮、每条回复合成一步。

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
import { buildTrace, readTrace, renderTrace } from '@new-harness/session-trace'

const turns = buildTrace(events)           // 任意 RecordEvent[]
const saved = await readTrace(home, id)    // <home>/sessions/<id>.jsonl
console.log(renderTrace(saved))
```

CLI：

```sh
npm run chat -- trace                      # 最近一条会话
npm run chat -- trace --session <id> --json
```

形状：

```text
TurnTrace  { turn, kind:'turn', id, name, startSeq, endSeq?, startAt, endAt,
             durationMs, status, outcome?, attributes,
             steps: StepTrace[], toolCount, modelCalls }
StepTrace  { step, phase?, node?, kind:'step', …span 公共字段…,
             models: ModelSpan[], tools: ToolSpan[] }
ModelSpan  { kind:'model', …span 公共字段… }
ToolSpan   { kind:'tool', …span 公共字段…, callId? }
```

各类 span 的 `attributes` 键：

| span | 键 |
|---|---|
| turn | `input`（单行，截断到 120 字符）、`source` |
| step | `step`、`implicit`（缺 `step/start` 时补的步）、`synthetic`（老会话合成步） |
| model | `step`、`provider`、`model`、`toolCount`、`contentLength`、`inputTokens`、`outputTokens`、`error` |
| tool | `callId`、`arguments`、`isError`、`contentLength` |

`phase` 与 `node` 是 step 的强类型字段而不是 attributes：它们表示这一步在当前构成模式里的身份，读取方直接取 `step.node`，不用在字符串表里翻。日志没有这份事实时（老日志、隐式步、老会话合成步）两个字段都省略，绝不填默认值。

## Understand the implementation

生命周期路径（存在任一 `turn/start`）：`turn/start` 开轮，`step/start` 开步并记下它声明的 `phase`/`node`，`request/header` 开一次模型 span（名为 `provider/model`），`assistant/message` 以 `ok` 关它并按 `toolCalls[]` 开工具 span，`assistant/attempt` 以 `error`/`cancelled` 关当前模型 span，`tool/result` 关闭 `callId` 匹配的工具 span（结果没有 `callId` 时配最早的等待者），`step/end` 关步，`turn/end` 关轮并收掉它下面还开着的 span。record 没有 `tool/call` 事件：调用就是 assistant 消息里的 `toolCalls` 条目，结果负责关它。

未闭合 span：新的 `turn/start`/`step/start` 先把上一条事件处仍开着的东西收尾；日志结束时，所有还开着的 span 以最后一条事件的时间收尾。这些 span 不写 `endSeq`、状态为 `running`，所以“开了没关”是看得见的，而不是被悄悄裁掉。被父 span 的显式 `turn/end` 收掉的 span 继承轮的终态（`ok`/`error`/`cancelled`）；在边界或日志末尾收尾的 span 得到 `running`。

顺序与时间：事件都带数字 `seq` 时先按它排序，所以乱序数组仍能把调用与结果配上。时间优先用事件 `time`；缺 `time` 时取前一条事件的时间，前导缺失取后一条，全都没有则用 0。`durationMs` 是 `endAt - startAt` 且下限为 0，时钟回退得到 0 而不是负时长。

老会话路径（没有 `turn/start`）：每条 `user/message` 开一轮；每条 `assistant/message` 或 `assistant/attempt` 合成一步，起点取前一条事件、终点取回复本身（`synthetic: true`）。工具挂在这条回复上，由结果关闭。这类轮没有 `endSeq`，状态按日志形状推断——最后一条 assistant 没请求工具且没有未收尾的东西时为 `ok`，否则 `running`；失败或取消的尝试让轮与步成 `error`/`cancelled`。父 span 的 `endAt` 会扩到盖住子 span，所以晚于合成步结束标记的工具结果仍落在步的时长里。

CLI 文本树只在日志真的记了 `phase`/`node` 时给 step 行追加 `node=`/`phase=`，所以老会话打印出来的行与改动前完全一致。

## Further Exploration

- [`@new-harness/session-persistence-jsonl`](../persistence-jsonl/README.md)——`readSessionEvents`。
- [`@new-harness/loop`](../../agent/loop/README.md)——写入生命周期事件与 `toolCalls`。
- [`@new-harness/session-projection`](../projection/README.md)——只要每轮摘要、不要树时用它。
- [`@new-harness/cli`](../../../apps/cli/README.md)——`trace` 命令。

## Model Experience

### What the model sees

不看到；trace 是宿主/读侧视图。

### Token effect

无。

### KV Cache effect

无。

## Known Limitations and Deferred Work

- **是投影，不是 tracer。** span 从日志事件推断；没有 `request/header` 的模型调用只能从步起点合成，没有结果的工具调用保持 span 开着。
- **节点事实只来自 `step/start`。** 构成模式出现之前写下的日志（以及 loop 没有宣告的步）没有 `phase`/`node`；投影如实报告缺失，不猜一个节点。step 的 `phase` 是节点类型，所以 `plan-execute` 的 plan 步读作 `phase: "think"`、`node: "plan"`。
- **没有 `tool/call` 事件。** 工具 span 从“请求它的 assistant 消息写入时”开始，不是工具真正开始执行时。
- **老会话的时间线是近似的。** 合成步以前一条事件为起点，工具 span 可能晚于步自己的结束标记（步的 `endAt` 会扩到盖住它们）。
- **孤立结果单独成 span。** `callId` 配不上任何请求的 `tool/result` 以一条单事件、名为 `tool` 的 span 暴露，而不是丢掉。
- **没有重试树。** 成功调用前多次失败尝试不会分组；每条 `assistant/attempt` 关掉 `request/header` 开的那个 span。
- **线性扫描、不缓存。** 每次调用都重读并重投影整份日志。

## Dev Note

这是 `session-projection` 的读侧搭档：那个回答“每轮发生了什么”，这个回答“时间花在哪”。容错规则是按 loop 真实的事件顺序（`step/start` → `request/header` → `assistant/message` → `tool/result` → `step/end`）写的，所以取消或限步失败的轮仍能得到一棵带可见开口的树，而不是建到一半的树。
