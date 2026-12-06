---
description: "从会话 record 的生命周期事件投影 turn → step → model/tool 的 span 树；容忍未闭合 span 与缺 callId，但拒绝早于这些事件的旧日志。"
kind: "package-reference"
---

# @new-harness/session-trace

[English](README.md) | 中文

## Summary

`@new-harness/session-trace` 把已保存会话的 record 事件投影成一棵 span 树：每个 turn 一个 `TurnTrace`，每步一个 `StepTrace`，其下挂 `model` 与 `tool` span。每个 span 带起止 seq、起止时间、时长与状态（`ok`、`error`、`cancelled`、`running`），所以崩溃、取消、限步失败的会话也能得到一棵可用的树。投影只读 `turn/*` / `step/*` / `request/header` / `assistant/*` / `tool/result`；没有 `turn/start` 的日志、或没有 `step/start` 的步，直接报出点名事件 seq 的错误，而不是猜一条退化时间线。它经 `readSessionEvents()` 读文件，不挂 record 服务。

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
StepTrace  { step, kind:'step', …span 公共字段…,
             models: ModelSpan[], tools: ToolSpan[] }
ModelSpan  { kind:'model', …span 公共字段… }
ToolSpan   { kind:'tool', …span 公共字段…, callId? }
```

各类 span 的 `attributes` 键：

| span | 键 |
|---|---|
| turn | `input`（单行，截断到 120 字符）、`source` |
| step | `step` |
| model | `step`、`provider`、`model`、`attempt`、`toolCount`、`contentLength`、`inputTokens`、`outputTokens`、`error` |
| tool | `callId`、`arguments`、`isError`、`contentLength` |

## Understand the implementation

生命周期路径：`turn/start` 开轮，`step/start` 开步，`request/header` 开一次模型 span（名为 `provider/model`），每条 `assistant/attempt` 以 `ok` / `error` / `cancelled` 关掉当前模型 span 并记下真实路由、attempt 序号与 token 用量（`assistant/message` 随后只给最近的模型 span 补 `contentLength`，并按 `toolCalls[]` 开工具 span），`tool/result` 关闭 `callId` 匹配的工具 span，`step/end` 关步，`turn/end` 关轮并收掉它下面还开着的 span。重试或 fallback 的下一跳没有开着的 span 时，在那条 attempt 事件上按自己的真实路由另开一个模型 span，所以每次真实 provider 调用都是按顺序的一个模型 span。record 没有 `tool/call` 事件：调用就是 assistant 消息里的 `toolCalls` 条目，结果负责关它。每一步、每次模型调用都必须有宣告：没有打开的 `step/start` 的 `request/header`、所在步没有 `request/header` 的 attempt 或 assistant 事件、缺 `callId` 的 `tool/result`、或出现在轮外的树相关事件都直接报错并点名事件 seq——不合成任何东西。

未闭合 span：新的 `turn/start`/`step/start` 先把上一条事件处仍开着的东西收尾；日志结束时，所有还开着的 span 以最后一条事件的时间收尾。这些 span 不写 `endSeq`、状态为 `running`，所以“开了没关”是看得见的，而不是被悄悄裁掉。被父 span 的显式 `turn/end` 收掉的 span 继承轮的终态（`ok`/`error`/`cancelled`）；在边界或日志末尾收尾的 span 得到 `running`。

顺序与时间：事件都带数字 `seq` 时先按它排序，所以乱序数组仍能把调用与结果配上。时间优先用事件 `time`；缺 `time` 时取前一条事件的时间，前导缺失取后一条，全都没有则用 0。`durationMs` 是 `endAt - startAt` 且下限为 0，时钟回退得到 0 而不是负时长。

CLI 文本树每个 span 一行；它没有 node/phase 词汇，因为投影里也没有。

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

## Known Limitations

- **是投影，不是 tracer。** span 从日志事件推断；没有 `request/header` 的模型调用直接报错，没有结果的工具调用保持 span 开着。
- **只认当前日志格式。** 没有 `turn/start`（或某一步没写 `step/start`）的日志以点名事件的错误拒绝；没有合成时间线，也没有 node/phase 元数据。
- **没有 `tool/call` 事件。** 工具 span 从“请求它的 assistant 消息写入时”开始，不是工具真正开始执行时。
- **孤立结果单独成 span。** `callId` 配不上任何请求的 `tool/result` 以一条单事件、名为 `tool` 的 span 暴露，而不是丢掉。
- **模型 span 是 attempt，不是逻辑调用。** 每条 `assistant/attempt` 关掉（重试的下一跳则新开）一个模型 span，所以带重试或 fallback 的 step 会看到多个带真实路由的模型 span；它们按顺序排列，不再分组成重试树。
- **线性扫描、不缓存。** 每次调用都重读并重投影整份日志。

## Dev Note

这是 `session-projection` 的读侧搭档：那个回答“每轮发生了什么”，这个回答“时间花在哪”。容错规则是按 loop 真实的事件顺序（`step/start` → `request/header` → `assistant/attempt` → `assistant/message` → `tool/result` → `step/end`）写的，所以取消或限步失败的轮仍能得到一棵带可见开口的树，而不是建到一半的树。
