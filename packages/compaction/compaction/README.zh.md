---
description: "对 record 日志做生成式历史压缩：token 预算触发、工具结果修剪、检查点摘要，以及只在空闲时执行的手动入口。"
kind: "package-reference"
---

# @new-harness/compaction

[English](README.md) | 中文

## Summary

`@new-harness/compaction` 提供 `ctx.compaction` service。它按配置的 token 预算或模型声明的上下文窗口判断历史压力，先修剪超大的工具结果，再把旧跨度替换成一条由摘要模型产出的检查点消息，并把每一步记成 `compaction/prune`、`compaction/checkpoint` 或 `compaction/failed` 事件。模型可见历史从 record 日志折叠而来，因此请求组装与回放读的是同一份替换跨度。手动入口 `compactNow` 只在 record 没有未闭合 turn 时执行。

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

装配层把部署配置与两个渲染依赖一起交给 service：

```ts
import { Compaction } from '@new-harness/compaction'
import { deriveMessageEntries } from '@new-harness/record'
import { toLlmMessage } from '@new-harness/loop'

const compaction = new Compaction(ctx, {
  historyBudgetTokens: 32_000,
  thresholdRatio: 0.8,
  headroomTokens: 8_192,
  retainRatio: 0.16,
  pruneTokens: 2_048,
  summary: { maxTokens: 2_048 },
}, {
  deriveEntries: deriveMessageEntries,
  renderMessage: toLlmMessage,
})
```

`deriveEntries` 是 record 的折叠（`deriveMessageEntries`）；`renderMessage` 是 loop 把 record 派生消息渲染成 `LlmMessage` 的函数。本包不保留第二份折叠或投影。

自动调用由 loop 侧发起：

```ts
const outcome = await ctx.compaction.compact(record, {
  trigger: 'pressure',            // 'pressure' | 'overflow'
  route: currentRoute,
  controls: stepControls,
  signal,
})
```

手动压缩只在空闲时执行：

```ts
const outcome = await ctx.compaction.compactNow(record, { route: currentRoute, signal })
// { outcome: 'busy', reason: 'turn-open' | 'compacting' | 'changed' }
// { outcome: 'nothing', reason, pruned? }
// { outcome: 'applied', checkpointSeq, pruned, historyBeforeTokens, historyAfterTokens }
```

阈值门只约束自动 `pressure` 调用。手动压缩只要存在可压跨度就执行；没有可压跨度时返回 `nothing`，`reason: 'nothing-to-compact'`。跨度价格低于检查点框定时无法产出更小的消息，以 `SUMMARY_NOT_SMALLER` 失败。

### 配置

| 键 | 含义 | 默认 |
|---|---|---|
| `contextWindow` | 部署声明的模型窗口；适配器声明优先 | — |
| `historyBudgetTokens` | 策略预算，不冒充模型窗口 | profile 行给 `32000` |
| `thresholdRatio` | 在 `窗口 × 比例` 处触发 | `0.8` |
| `headroomTokens` | 输出与安全余量 | `8192` |
| `retainTokens` / `retainRatio` | 压缩后保留的原文 token；互斥 | `0.16` |
| `pruneTokens` / `pruneHeadRatio` | 单条工具结果修剪阈值（`0` 关闭）与开头占比 | `2048`、`0.75` |
| `summary.provider` / `summary.model` | 摘要路由；同给或同缺 | 当步路由 |
| `summary.maxTokens` / `summary.contextWindow` | 摘要输出上限与路由窗口声明 | `2048` |
| `auto` | `false` 停用压力与溢出触发，保留手动入口 | `true` |
| `modelPolicies` | 精确 `{provider, model}` 覆盖 | `[]` |

挂载期校验拒绝未知键、类型错误、`retainTokens` 与 `retainRatio` 同给、比例越界、`pruneTokens` 落在 `(0, markerPrice+1]`、重复的 `modelPolicies`，以及只配了一半的摘要路由。需要输出上限才能算的数值自洽在首次解析时校验：`W − O − H > 0`、`0 < retain < threshold`。`COMPACTION_CONFIG_SCHEMA` 是同一份校验的 JSON Schema，供 host 行与 profile catalog 使用；`DEFAULT_HISTORY_BUDGET_TOKENS` 是 profile 行使用的 `32000` 默认值。

### 错误路径

`CompactionError.code` 是稳定码：

- `CAPACITY_TOO_SMALL` —— 窗口、输出预留与余量算不出高于稳定开销的正阈值；配置错误。
- `NO_CAPACITY` —— 既没有窗口也没有预算，摘要路由也没有发送窗口。自动触发记 `compaction/failed` 后继续；手动入口抛错。
- `SUMMARY_INPUT_OVER_BUDGET` —— 缩到最早安全边界仍装不下摘要发送预算。
- `SUMMARY_TOOLS_UNKNOWN` —— 跨度里有工具调用，但没有任何 `request/snapshot` 声明工具。
- `SUMMARY_EMPTY`、`SUMMARY_NOT_SMALLER`、`SUMMARY_FAILED`、`CANCELLED` —— 摘要调用或结果不可用。
- `PRUNE_WRITE_FAILED` —— 修剪替换 append 失败；本次压缩中止，已写入的修剪保留。
- `FLUSH_FAILED` —— 检查点已经 append，但 `ctx.sessionPersistence.flush()` 抛错。调用方不得把这次压缩当作已持久化。

## Understand the implementation

1. **容量** —— `resolveCapacity()` 解析 `W`（适配器窗口，配置只补缺）与 `B`（预算）。更早触发的来源绑定阈值，`retainBase` 跟着绑定的来源走。`retain = min(retainTokens ?? floor(retainBase × retainRatio), threshold − stableOverhead − 1)`。`stableOverhead` 取最近有内容快照里的 system 与工具声明，因此瞬态注入不会变成配置错误。
2. **运行期门** —— 每步用 `currentOverhead`（header 估算总量减去 header 之前的历史价，含注入与图片）判断；达到阈值就跳过本步主动压缩、不写事件。
3. **修剪** —— 触发后，全部可见历史里价格超过 `pruneTokens` 的工具结果变成「头 + 标记 + 尾」。替换复核为不超过 `pruneTokens` 且严格更短，否则不写。修剪覆盖保留尾部与当前轮。
4. **选区** —— 正向 open 集扫描标出安全边界：跨度内每个工具调用都有结果，且下一条不是 tool 消息。保留起点是「尾部价仍 ≥ `retain`」的最大下标。跨度恒从 `0` 开始，新检查点因此吸收旧检查点。
5. **摘要** —— 跨度加固定八节指令交给 `ctx.llm.call()`。跨度里的图片变成 `[image <id>]` 文本占位；摘要看不到图片字节。发送预算是摘要窗口减去输出上限、指令价与工具声明价。摘要路由没有窗口声明且不是当步路由时，`historyBudgetTokens` 只作为策略输入预算使用，不当作窗口。
6. **缩小判据** —— 真正写进历史的检查点消息（框定 + 摘要）必须严格便宜于跨度，否则 `SUMMARY_NOT_SMALLER`。
7. **写入** —— 一条 `compaction/checkpoint` 事件，`replace.startSeq = 0`。事件记录摘要最后一次尝试真实落到的 provider/model（含 fallback）与用量。手动压缩在摘要调用后重读日志，只有没有新 turn、没有新消息让尾部失效、上一条检查点未变、`endSeq` 仍是安全边界时才 append；这次检查与 append 之间没有 `await`。一个 turn 里摘要失败后，本 turn 的压力触发被跳过（`nothing`，`reason: 'suppressed'`）；下一个 turn 正常重试。

`inject()` 的文本不进 record，压缩无法遮蔽它。`steer` 写成普通 `user/message`，属于可压缩历史。隐藏跨度里的图片在日志与派生历史里保留附件引用；只有摘要请求把它们换成占位文本。

## Further Exploration

- [`@new-harness/record`](../../core/record/README.md) —— `deriveMessageEntries`、替换跨度与替换事件白名单。
- [`@new-harness/loop`](../../agent/loop/README.md) —— `toLlmMessage`、步事件，以及带 system 与 tools 的请求快照。
- [`@new-harness/llm-token-meter`](../../llm/token-meter/README.md) —— `estimateMessagesTokens`、`estimateTextTokens` 与工具 schema 计价。
- [`@new-harness/session-persistence`](../../session/persistence/README.md) —— 手动入口用到的 `flush()` 落盘屏障。

## Model Experience

### What the model sees

压缩后，早前跨度是一条 `user` 消息，框定为 `[上下文检查点] … <checkpoint>…</checkpoint>`。指令要求八个固定 Markdown 节（目标与约束、已确认的决策、代码与文件、错误与修复、仍然有效的工具事实、未完成的工作、当前位置、下一步），逐字保留路径、命令、错误串与标识符，并在已有 `<checkpoint>` 块时合并而不是搬运。指令还要求：历史里可能包含当前正在处理的用户请求；若最后一条 user 消息的要求尚未完成，要写进未完成的工作与下一步，并在目标与约束里逐字保留关键约束。最近的尾部原样保留，包括当前轮较晚的消息。

### Token effect

释放量按文本 token 报告：跨度为 `historyBeforeTokens`，检查点消息为 `historyAfterTokens`。图片按 0 历史 token 计；引用仍在历史里，但字节不进摘要。压力估算是本地字符级启发式，不是 provider 计费。

### KV Cache effect

检查点从跨度起点改写前缀，缓存从该点起失效。修剪一条工具结果从那条消息起失效。原样保留尾部把失效范围限制在被改写的前缀内。

## Known Limitations

- **摘要用量不计价。** `compaction/checkpoint.usage` 记录 provider 返回的计量，但用量页面只统计 `assistant/attempt` 调用；摘要调用不出现在那里。
- **摘要读不到图片。** 占位保留身份，不保留内容。只有图片、几乎没有文本的跨度可能因为检查点消息无法低于近零文本价而失败 `SUMMARY_NOT_SMALLER`。
- **极短的手动跨度不能缩小。** 手动压缩不看压力阈值，但检查点消息仍必须比跨度便宜；低于框定价的跨度以 `SUMMARY_NOT_SMALLER` 失败，而不是写一条更大的检查点。
- **图片 token 不在历史价里。** 图片密集会话的压力估计偏低；`headroomTokens` 吸收差额。
- **旧 header 不重估。** 在 `estimateMessagesTokens` 计入 `toolCalls.arguments` 之前写入的 header 仍是旧口径，压力会偏低直到第一条新 header。升级即新会话，没有迁移。
- **无容量是稳定失败。** 窗口、预算、摘要窗口都不配置的部署，在手动/溢出压缩时得到 `NO_CAPACITY`，而不是静默兜底。
- **小窗口必须显式配 `contextWindow`。** 只给默认 32000 预算时，约 40k 以下的窗口可能触发过晚；这类部署必须声明 `contextWindow`，否则只保证稳定失败，不保证救回。
- **flush 失败会留下内存中的检查点。** append 已经发生，同一进程的 `deriveMessages()` 会看到它；它没有落盘，也不报告为 applied。
- **单条超大的非工具尾部消息不会被压缩。** 如果最后一条消息本身就超出窗口、它之后没有边界，压缩无法降低压力；溢出恢复最终以 loop 的稳定上下文窗口文本结束。
- **旧会话的门不在本包。** 读取旧会话文件由 `@new-harness/session-persistence-jsonl` 的版本检查失败；本包不迁移、不忽略。

## Dev Note

算法放在纯函数里（`config`、`capacity`、`selection`、`prune`、`summary`），每条规则不需要模型就能测。Service 只负责顺序、事件与落盘。两个注入依赖存在的原因是请求组装与回放必须共用一份折叠与一套渲染：在这里留第二份会让请求视图与事件视图分叉。`compaction/prune` 与 `compaction/checkpoint` 是仅有的替换事件类型；`compaction/failed` 不带 `replace`，白名单由 record 层强制。
