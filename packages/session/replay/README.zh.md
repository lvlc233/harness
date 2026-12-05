---
description: "从已保存会话的 record 事件重建每步模型请求并校验日志可回放性；每条失败的 check 都点名事件 seq 与类型。"
kind: "package-reference"
---

# @new-harness/session-replay

[English](README.md) | 中文

## Summary

`@new-harness/session-replay` 只回答一个问题：一个已保存会话的每步模型请求能不能从日志重建出来，不能的话为什么。它把 record 事件交给 `replayRequests()`（来自 `@new-harness/loop`）——后者按 `request/header` + `request/snapshot` 把每步拼回一个请求——再叠上这些一致性校验：轮次投影、`seq` 严格递增、header/snapshot/step 三方配对、`toolCalls` ↔ `tool/result` 按 `callId` 配对、轮次闭合、JSON 层可读。每条失败 check 的 `detail` 都点名出问题事件的 `seq` 与类型，所以 `ok=false` 从来不是最终答案。这一片只重建与校验，不重发任何模型请求（`verification: 'verify'`）。没有生命周期事件的日志记一条失败的 `turns/projection`，不会被猜成一条时间线。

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
import { buildReplay, verifySession, renderReplay } from '@new-harness/session-replay'

const report = buildReplay(events)                  // 任意 RecordEvent[]
const saved = await verifySession(home, id)         // <home>/sessions/<id>.jsonl
if (!report.ok) console.error(report.errors.join('\n'))
console.log(renderReplay(saved))
```

CLI：

```sh
npm run chat -- replay                     # 最近一条会话
npm run chat -- replay --session <id>
npm run chat -- replay <id> --json         # 完整报告的 JSON；任一 check 失败时退出码 1
```

形状：

```text
ReplayReport { sessionId?, verification: 'verify', ok, turns: TurnSummary[],
               requests: ReplayRequest[], notSent: NotSentStep[],
               checks: ReplayCheck[], errors: string[], degraded: string[] }
ReplayRequest { turn, step, model?, messageCount, toolCount, tools: string[] }
NotSentStep   { turn, step, outcome: 'failed' | 'cancelled', error? }
ReplayCheck   { id, ok, detail }
```

`checks` 的顺序固定：

| id | 通过条件 | 失败时 detail 点名 |
|---|---|---|
| `turns/projection` | 日志有 `turn/start`，每轮摘要能投影出来 | 投影错误（没有生命周期事件的日志在这里失败） |
| `seq/monotonic` | 每条事件都有数字 `seq`、严格递增、没有重复 | 缺数字 seq 的事件、重复/倒退的 seq，两条事件的下标与类型 |
| `request/rebuild` | `replayRequests()` 接受日志，每个 `step/start` 都有重建请求，或属于从未发出请求的失败步（`notSent`），且重建请求数与 `request/header` 事件数一致 | `replayRequests()` 的异常文本，或缺请求的每一步（`turn N step M (seq S)`） |
| `tool/results` | 每个 `assistant/message.toolCalls[]` 都有同 `callId` 的 `tool/result` | 每个没配上的调用：`call <id> (<name>) in turn N at seq S` |
| `turn/closed` | 每个 `turn/start` 都有 `turn/end` | 每个未闭合轮（`turn N (turn/start at seq S)`）与每个孤立 `turn/end` |
| `events/readable` | 每条事件是对象、有类型、`data` 非空、可 JSON 序列化，并带该类型需要的数字/字符串字段（`step`、`index`、`toolCalls`、工具名） | 事件下标、`seq`、类型与解析/序列化或缺字段错误 |
| `expect/match` | 每条 `expect` 断言成立 | 轮数不符或从未被请求的工具 |

`allowOpenTail: true` 把最后一类失败变成通过的 check，detail 以 `warning:` 开头：崩溃的轮会在日志末尾留下开着的尾巴，读它不该要求先改日志。

`expect` 是可选的，断言的是日志而不是活着的模型：`{ turns: 2, tools: ['read'] }` 表示恰好投影出两轮，且 `read` 被某条 `assistant/message.toolCalls` 请求过。

`degraded` 记录这份报告覆盖不到什么；今天只有「空日志」一种。没有请求证据的日志不算降级——`request/rebuild` 直接失败，因为重建不了的日志不是被验证过的日志。

`notSent` 列出「请求还没构造出来就失败」的步：有 `step/start`，但没有 `request/header`/`request/snapshot`，且 `step/end` 带 `outcome: 'failed' | 'cancelled'`。它们不让 `ok` 变 false——日志如实记录了「什么都没发出去」；`renderReplay()` 会把它们打在 `not sent` 块里。completed 轮缺 snapshot 仍判 `request/rebuild` 失败，因为那是丢了证据，不是没发出。

## Understand the implementation

一次线性扫描（`scanPositions()`）收集所有 check 共用的事实表：`step/start` / `request/header` / `request/snapshot` 各自的事件位置、仍未闭合的 `turn/start`、孤立 `turn/end` 的 seq、被请求的工具调用、`tool/result` 的 callId 集合与显式失败的 `step/end` 终态。轮次编号只跟 `turn/start` 走；第一条轮起点之前的事件记为 turn 0，缺 step/index/工具名的字段记进 `badFields`，不填猜测值。

请求重建本身是委托的：`replayRequests()` 扫同一份日志，按步保留最后一个 `request/header`，把只写 hash 的快照对上前一条快照，核对快照 hash 与 header/step 配对，按每个快照返回一个请求。它抛错（hash 被改、孤立快照、缺 header）就变成 `request/rebuild` 的失败文本，命令照样打印报告而不崩。`replayRequestsOf()` 再把重建结果与快照位置表对齐，给每个请求标上它属于哪一轮——`ReplayedRequest` 带步号，但不带轮次。

其余 check 是独立的遍历或推导：`seq` 顺序看原始数组，工具配对拿扫描到的调用对 `tool/result` 的 callId 集合，轮次闭合看未闭合标记，可读性靠重新序列化每条原始事件（`JSON.stringify` 会暴露循环引用；空 payload 也点名，因为没有任何字段的 `data` 载不动一条事件的含义）。

恢复时补的 `TOOL_OUTCOME_UNKNOWN:` 结果就是普通的 `tool/result`：它参与工具配对，replay 只重建请求、不执行工具，所以不会重放副作用或重试调用。

只有 `checkExpect()` 看日志形状之外的东西：`expect.turns` 与 `projectTurns()` 的轮数比较，`expect.tools` 与经 `assistant/message.toolCalls` 请求过的名字比较（只在 `request/header.tools` 里声明、从未被请求的工具不算满足）。

## Further Exploration

- [`@new-harness/loop`](../../agent/loop/README.md) —— 写入 `request/header` / `request/snapshot`，并拥有 `replayRequests()`。
- [`@new-harness/session-persistence-jsonl`](../persistence-jsonl/README.md) —— `readSessionEvents`。
- [`@new-harness/session-projection`](../projection/README.md) —— `report.turns` 里的每轮摘要。
- [`@new-harness/session-trace`](../trace/README.md) —— 同一批事件的 span 树。
- [`@new-harness/cli`](../../../apps/cli/README.md) —— `replay` 命令。

## Model Experience

### What the model sees

什么都看不到。报告是从已有日志派生的宿主/读侧视图，不发起模型调用。

### Token effect

无。这一片从不发送请求。

### KV Cache effect

无。

## Known Limitations and Deferred Work

- **只做校验。** 报告的 `verification` 恒为 `verify`；不重发请求、不比对回复。真实重放是下一片。
- **只认当前日志格式。** 没有 `turn/start` 的日志在 `turns/projection` 失败；没有按消息分组的回退。
- **工具配对严格按 `callId`。** 没有 `callId` 的 `tool/result` 无法证明它应答哪次调用，因此不算满足。
- **自注册的 record 投影不可见。** `replayRequests()` 用 record 的内置投影派生历史，所以历史来自自定义投影的会话无法逐字节重建。
- **空 payload 记失败。** `data` 没有任何字段的事件被报成不可读，而不是假定它有含义。
- **没有重试树，也不跨轮带上下文。** 每步请求独立重建；多次失败尝试不会分组。

## Dev Note

这个包是 loop 写入侧请求日志的读侧对偶：loop 写 `request/header` + `request/snapshot`，正是为了让这个包能证明一份日志可回放。check 的顺序按真实重放会先倒下的顺序排——seq、请求配对、工具配对、轮次闭合——每条都用 `seq` 解释自己，因为只会说 `ok=false` 的校验器没法据以行动。
