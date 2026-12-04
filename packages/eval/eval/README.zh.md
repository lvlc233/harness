---
description: "把录制的会话当作用例，在最小 harness 上用脚本化 provider 和回放的工具结果重跑；断言轮数/工具/每轮最终回复，并证明注入的 provider 故障会大声失败。"
kind: "package-reference"
---

# @new-harness/eval

[English](README.md) | 中文

## Summary

`@new-harness/eval` 把一个录制的会话变成一个可复现的用例并执行它。一个用例是一个目录：`session.jsonl`（普通 `record` 事件行，或带 `{"format":"new-harness.session"}` header 的持久化会话文件——header 会被跳过）加可选的 `case.json`（`preset`、`expect` 与 `fault`）。运行器先用 `buildReplay()`（`@new-harness/session-replay`）校验录制；结构坏掉的日志只报 `structure: …`，不执行任何东西。否则组一个最小 harness——只装 `@new-harness/bundle-core`，因此不挂文件、shell、web、MCP 工具——并注入脚本化 `llmFactory`：第 N 次调用回放录制里第 N 条 `assistant/message`；夹具里出现过的工具都按录制好的 `tool/result` 应答。写了 `preset` 时由那个构成模式的骨架推进这一轮，所以执行出的 `step/start` 带它的 `phase`/`node`。录制的 `turn/start` 输入按轮喂入，收集新写下的事件，`expect` 断言执行出的轮数、按顺序请求过的工具名、每轮最终 assistant 文本、按轮的 step 节点序列与按节点的 token 用量（跨轮合计）。`fault` 在第 N 次模型调用注入 `throw` 或 `abort`，必须表现为 `agent/error` 且该轮失败/取消——注入没生效就是失败，永远不会被当成静默通过。既没有 `expect` 也没有 `fault` 的用例只做结构校验、不启动 harness，因此完全没有副作用。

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
import { loadCase, runCase, runFixtures, renderEvalReport } from '@new-harness/eval'

const result = await runCase('tests/fixtures/two-turns-with-tool')   // 单个用例目录
const report = await runFixtures('tests/fixtures')                    // 全部用例子目录
if (!report.ok) console.error(renderEvalReport(report))
```

CLI：

```sh
npm run chat -- eval run tests/fixtures
npm run chat -- eval run tests/fixtures --json   # { dir, ok, cases }；有失败用例时退出码 1
```

用例布局：

```text
tests/fixtures/<case>/
  session.jsonl   # 录制的 record 事件；会话文件的 header 行会被跳过
  case.json       # 可选
```

`case.json`：

```json
{
  "name": "mode-plan-execute",
  "preset": "plan-execute",
  "expect": {
    "turns": 1,
    "tools": ["read_note"],
    "replies": ["Done: read the note."],
    "steps": [
      [
        { "phase": "think", "node": "plan" },
        { "phase": "react", "node": "execute" },
        { "phase": "react", "node": "execute" },
        { "phase": "think", "node": "summarize" }
      ]
    ],
    "usage": [
      { "node": "plan", "inputTokens": 10, "outputTokens": 4 },
      { "node": "execute", "inputTokens": 50, "outputTokens": 11 },
      { "node": "summarize", "inputTokens": 40, "outputTokens": 7 }
    ]
  },
  "fault": { "call": 2, "kind": "throw" }
}
```

每个字段都可省略。`preset` 是回放跑在哪个构成模式下（内置模式或 `<home>/presets/<name>.md`）；不写就按 harness 缺省——只有一段 `react` 节点。`expect.turns` 是执行出的轮数；`expect.tools` 逐位比较回放模型按顺序请求过的工具名（顺序不同、多了或少了都失败）；`expect.replies` 精确比较每轮最后一条 `assistant/message` 的 `content`（不裁剪空白），每个执行出的轮次都要有一条。`expect.steps` **按轮分组**比较执行出的 `step/start` 序列：第 i 项对应第 i 轮，外层长度必须等于执行出的轮数；每轮内逐位比较它声明的 `phase`/`node` 字段（写 `{}` 会被拒绝）。分组本身也是契约——展平会放过「两轮各 [think, react]」与实际「[think, think] + [react, react]」这种轮内错序。`expect.usage` 跨轮汇总每个跑过节点的 step 的 `assistant/message.usage`，按 `node` id 比较声明的 token 合计；声明过的节点必须真的执行过，同一节点只能出现一次。`fault.call` 是 1-based 的模型调用序号，与录制里 `assistant/message` 的出现顺序对齐；`fault.kind` 取 `"throw"`（provider 抛错，该轮必须以 `failed` 收尾）或 `"abort"`（流以 `aborted` 结束，该轮必须以 `cancelled` 收尾）。`case.json` 里未知或拼错的字段会被拒绝，而不是忽略。

形状：

```text
CaseResult { name, dir, ok, failures: string[], produced? }
CaseProduced { turns, replies: (string|undefined)[], tools: string[],
               steps: ProducedStep[][], outcomes: (string|undefined)[],
               errors: string[], toolResults, providerCalls }
ProducedStep { phase?, node?, inputTokens?, outputTokens? }
EvalReport { dir, ok, cases: CaseResult[] }
```

`steps` 按轮分组：第 i 项是第 i 个执行出的轮的 step（该轮没写 `step/start` 时是空数组）。失败项总是带断言名与期望/实际，例如 `expect.replies[turn 1]: expected "goodbye", got "hello"`、`expect.tools: expected [read_note], got []`、`expect.steps[turn 1]: expected [plan(think) → summarize(think)], got [plan(think) → execute(react) → summarize(think)]`、`expect.steps[turn 2][1].node: expected "summarize", got "execute"`、`expect.steps: expected 1 turn group(s), got 2`、`expect.usage[node "execute"].inputTokens: expected 999, got 50`、`fault: injected throw on model call 2 never surfaced as agent/error (silent success)`，或 `structure: tool/results: 1 of 1 tool call(s) have no tool/result …`。节点顺序错时先打印该轮两条完整序列，再逐位点名差异，不用自己拼出 diff。

## Understand the implementation

加载：`loadCase()` 读 `session.jsonl`（文件缺失或读不动是 `load:` 失败，不会从 `runCase()` 里抛出），跳过开头的会话格式 header，并拒绝不是「带数值 `seq` 与非空 `type` 的 JSON 对象」的行。`case.json` 可选，字段严格校验：`preset` 必须是非空字符串；`expect.steps` 的每一项要写 `phase` 或 `node`；`expect.usage` 的每一项要有 `node` 与至少一个 token 合计；同一节点重复出现会被拒绝。

校验：对录制事件跑 `buildReplay()`。除一项外，任何失败的 check 都变成 `structure: <check id>: <detail>` 失败项，用例到此为止——不组 harness、不调用模型。录制带 `request/header` + `request/snapshot` 时，`request/rebuild` 必须通过；手写夹具通常两者都没有，这时跳过 `request/rebuild`——它是会话回放的契约，不是用例结构的前提；seq、工具配对、轮次闭合与可读性仍然生效。

计划：`planRecording()` 抽出用户输入（`turn/start.input`）、每次模型调用要回放的一条回复（`assistant/message.content` + `toolCalls`，含 `usage`）、按序的工具调用，以及 `callId → tool/result` 映射。

执行：用例会拿到临时 `home` 与 `cwd`（结束后都删除；测试里可用 `RunCaseOptions.home`/`.cwd` 固定它们来断言副作用）。最小 `ResolvedProfile` 只加载 `@new-harness/bundle-core`，所以工具表面初始为空；`preset` 由 core bundle 按入口同样的方式解析（`getPreset(home, name)`，内置模式可用）。脚本化 provider 在工厂闭包外累计调用序号，因为注册表每次调用都重新构建 provider：第 N 次调用要么注入声明的故障，要么按录制回复 N 产出 `text-delta` + `tool-call` + `done`；录制不够用时抛错，而不是编一个回复。夹具里的每个工具名都声明在 agent 的 scoped 工具视图上，executor 不做任何真实动作：按「工具名 + 解析后的参数」（稳定 JSON 比较，退回同名第一条未消费调用）匹配录制里的调用，返回录制的 `content`/`isError`；没有录制结果时返回 `isError` 结果。

断言：逐轮喂输入期间捕获 `record/append`（只留本次会话的 record）与 `agent/error`。`whenIdle()` 被拒绝就停止喂后续输入，因此故障之后的输入不会被算成成功轮次。`summarizeProduced()` 从新事件推出执行轮数、每轮最终 assistant 文本、按序工具名、`turn/end` outcome，以及按轮分组的 step：每条 `turn/start` 开一组，`step/start` 往当前组追加条目（事件声明了 `phase`/`node` 就带上），该 step 内每条 `assistant/message.usage` 都累加到它上面。没有 `node` 的 step（只做结构校验、不启动 harness 时从录制投影）会保留，但满足不了节点断言。`expect` 对实际事实逐项比较；没有声明 `fault` 时任何 `agent/error` 都判失败。有 `fault` 时三条证据缺一不可：声明的调用真的发生了、发出了 `agent/error`、最后一轮以该 kind 对应的 outcome 收尾。`runFixtures()` 按名字排序用例子目录（目录本身是单个用例时直接跑它），并跳过两个用例文件都没有的子目录。

## Further Exploration

- [`@new-harness/session-replay`](../../session/replay/README.zh.md) —— `buildReplay()`，本包复用的结构校验。
- [`@new-harness/base`](../../bundle/base/README.zh.md) —— `createHarness()` 与 `llmFactory` 注入点。
- [`@new-harness/bundle-core`](../../bundle/core/README.zh.md) —— 评测用例唯一加载的 bundle。
- [`@new-harness/loop`](../../agent/loop/README.zh.md) —— provider 失败时写 `assistant/attempt` 与 `turn/end`；故障断言依赖这条路径。
- [`@new-harness/cli`](../../../apps/cli/README.zh.md) —— `eval run` 命令。

## Model Experience

### What the model sees

没有真实的模型调用。脚本化 provider 确实收到 loop 组好的 `ChatRequest`（请求组装路径被真实执行），但它忽略请求、只回放录制，所以评测覆盖了请求组装而不发网络请求。真正进入该请求的工具 schema 是夹具自己声明的工具——core bundle 一个都不挂。

### Token effect

无。没有任何 provider 请求离开进程；录制的 `usage` 只被放回 `done` 事件，让写出的日志与录制一致。

### KV Cache effect

无。

## Known Limitations and Deferred Work

- **只回放文本与工具调用。** 录制的回复带正文、工具调用与用量；录制里的图片（`blocks`）与文件附件不回放。
- **工具结果按「名字 + 参数」匹配。** executor 只拿到已解析参数、拿不到 `callId`，所以同一工具、同一参数的两次录制调用按顺序匹配；参数完全相同但结果顺序不同的录制无法区分。
- **回放用的 harness 不是生产 harness。** 只挂 `bundle-core`，因此其它 bundle 给的 system prompt、instructions、压缩与工具都不在；用例校验的是 loop/provider/工具回放行为，不是完整 bundle 栈。
- **`expect` 是相等比较，不是匹配器。** 没有正则、子串或部分对象断言；用例要么与录制事实完全一致，要么失败。`expect.steps` 只是形状上的例外：仍然是精确比较，但每一项可以只声明 `phase`、只声明 `node`，或两者都声明；轮分组本身也要断言（外层每个执行出的轮各一项）。
- **节点断言需要节点事实。** `phase`/`node` 序列来自执行出的 `step/start`；只做结构校验（没有 `expect`/`fault`）时是从录制投影的，所以没有这两个字段的老录制没有节点可断言。
- **是按节点用量，不是逐步请求。** `expect.steps` 覆盖每轮节点走向、`expect.usage` 覆盖按节点跨轮 token 合计；每步的请求内容、耗时与每步工具集合仍不在断言里。
- **故障按模型调用序号声明。** 只对第 N 次调用注入，没有概率、持续时长或随机故障模型。
- **录制回复少于调用次数就失败。** 这是刻意的（不编造回复），代价是「依赖重试才成功的会话」需要把重试行为录进日志，而不是交给运行器模拟。

## Dev Note

运行器的价值在于每一步都是录制里的事实：同一份日志永远产生同样的输入、回复与工具结果，而且夹具目录之外什么都不读、不写。这也是空 executor 与「只装 core」的空工具表面必须存在的理由——一个其实写了文件却显示「通过」的用例，比没有评测更糟。故障用例把这件事推到终点：通过意味着注入的失败真的被观察到并被正确分类，所以「注入后什么都没发生」是测试失败，不是通过。
