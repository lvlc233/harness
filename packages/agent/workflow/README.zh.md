---
description: "Workflow 脚本编排：纯 vm 引擎 + `workflow` 工具，让模型写一段 JavaScript 用 agent()/parallel()/pipeline()/phase()/log() 扇出 subagent，执行前经 ctx.approval 审阅。"
kind: "package-reference"
---

# @new-harness/workflow

[English](README.md) | 中文

## Summary

`@new-harness/workflow` 运行一段模型编写的 JavaScript，编排 subagent 并返回 JSON 值。脚本可调用 `agent(prompt, {label?, provider?})`、`parallel(thunks)`、`pipeline(items, ...stages)`、`phase(name)` 与 `log(message)`；支持顶层 `await`，最后必须 `return <可 JSON 序列化值>`。包分两层：`runWorkflowScript()` 是纯引擎（只依赖注入的 `runAgent`，不依赖 subagent 或模型），`mountWorkflowTool()` 把它暴露成 `workflow { script }` 工具，由默认组合中 tools bundle 的 `workflow` 行挂载。执行前工具会请 `ctx.approval`（或注入的 `approve`）审阅**脚本原文**；拒绝或没有审批通道时失败关闭并返回 `isError`，不会创建 vm、不会启动任何 subagent。vm context 隐藏 Node 全局（没有 `require`/`process`/`fs`/网络），有脚本长度与超时上限，但 **vm 不是安全边界，审批才是**：脚本应当被当作“人类/策略已经允许的任意用户代码”。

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

一行挂载工具；挂载本身不碰 approval/subagents，执行时才需要 `ctx.approval`（或 `options.approve`）、`ctx.subagents` 与调用方 agent。

```text
import { mountWorkflowTool } from '@new-harness/workflow'

const dispose = mountWorkflowTool(ctx, { cwd, timeoutMs: 120_000, maxScriptLength: 20_000 })
```

模型调用 `workflow`，只给一个必填字符串：

```json
{
  "script": "phase('review'); const reviews = await parallel([() => agent('Review src/a.ts'), () => agent('Review src/b.ts')]); return { reviews }"
}
```

脚本体是纯 JavaScript（不是 TypeScript），以 async 函数运行（可用顶层 `await`），最终 `return` 必须可 JSON 序列化；不写 `return` 得到 `null`。`agent()` 选项：`label`（显示名）与 `provider`（模型 provider，映射为 subagent 的 `route.provider`）。`parallel(thunks)` 并发跑所有无参函数，结果按入参顺序返回。`pipeline(items, ...stages)` 让每个 item 顺序过 stages、不同 item 并发；stage 收到 `(上一阶段值, 原始 item, index)`。`phase()`/`log()` 只记录进度。

工具结果是 JSON 文本。成功：`{ ok: true, result, agentsStarted, agents, phases, logs, durationMs }`。失败：`{ ok: false, error, errorKind, agentsStarted, agents, phases, logs, durationMs }` 且 `isError: true`；`agents` 永远保留已完成/已失败的 subagent 记录，所以脚本抛错或超时时，已经完成的工作仍可见。

程序化消费方可以跳过工具直接调引擎：

```text
import { runWorkflowScript } from '@new-harness/workflow'

const outcome = await runWorkflowScript(script, {
  async runAgent(prompt, options, signal) { return await mySubagent(prompt, signal) },
}, { timeoutMs: 30_000, maxScriptLength: 20_000 })
```

## Understand the implementation

引擎创建一个只含 `agent`、`parallel`、`pipeline`、`phase`、`log` 的 `vm` context；`codeGeneration: { strings: false, wasm: false }` 禁掉动态 `eval`/`Function`。脚本编译成 `(async () => { ...script })()`，用 vm 的同步 `timeout` 执行（所以 `while (true) {}` 会被打断）。第一次 `await` 之后 vm 的 timeout 不再生效，所以第二层计时器兜住整次运行：超时后把运行标记为 timeout，并 abort 传给每个 `runAgent` 的 `AbortSignal`；脚本 Promise 本身无法被强杀（见限制）。返回值经过 `JSON.stringify`/`JSON.parse` 归一化，既校验可序列化，也把值搬出 vm realm，避免宿主里 `deepEqual`/`instanceof` 的跨 realm 假阴性。

`agent()` 先校验参数、在 await 之前记录调用，再等 hook 返回文本。hook reject 时记录保留错误，Promise 以 `agent "<label>" failed: <原因>` reject；失败不会被转成静默的 `null`。脚本级失败（抛错、超时、非法返回）变成 `ok: false` 的结果，仍保留全部完成/失败的 agent 记录、phase 与 log。`parallel()` 用 `Promise.all`（输入顺序、首个 rejection 传播）；`pipeline()` 把每个 item 映射成独立 async 链，所以单个 item 内 stage 有序、item 之间重叠。v1 的并发不设上限，由脚本自己控制扇出规模。

真正有授权能力的是工具层：它解析 `options.approval ?? ctx.approval`（也支持显式 `approve` 回调供入口/测试使用），发送 `{ kind: 'command', command: script, cwd, tool: 'workflow' }`；false 或没有 provider 时在建 vm 之前就返回 `isError`。批准后才以调用方 agent 为 parent 启动 subagent；每个 activation 在 `finally` 释放，abort 信号会 interrupt 已启动的 subagent。工具结果不流式返回子 agent 正文，只返回最终 JSON 包络。

## Further Exploration

- [`@new-harness/tool-team`](../tool-team/README.md) —— `team` 工具与改名为 `workflow_steps` 的旧步骤式 workflow。
- [`@new-harness/subagent`](../subagent/README.md) —— activation 树、深度与释放。
- [`@new-harness/approval`](../../approval/approval/README.md) —— 脚本审阅经过的审批 seam。

## Model Experience

### What the model sees

一个工具 schema（`workflow`，`script` 字符串）和一个 JSON 结果包络：脚本值、agent 记录（prompt、label、文本/错误）、phases、logs 与耗时。模型看不到中间子 agent 消息或部分流式文本；它写脚本，引擎收集结果，工具等全部结算后一次返回。

### Token effect

只有最终包络进入父级上下文。子 agent 的轮次各自计费；聚合结果通常比逐个 child 输出小，因为脚本自己选择返回什么。

### KV Cache effect

无直接影响：工具只多一个 schema，结果追加在本轮末尾；没有任何 workflow 状态注入系统提示词。

## Known Limitations and Deferred Work

- **vm 不是安全边界。** 它从 context 里去掉 `require`/`process`/`fs`/网络并禁用动态代码生成，但不保证逃逸不可能；真正的控制是执行前的 `ctx.approval`。不要在没有任何审批 provider 的情况下暴露 `workflow`。
- **审批单位是脚本原文。** 请求用 `kind: 'command'` 携带完整脚本文本，provider 只能整体允许/拒绝；没有逐 `agent()` 或逐行审阅。
- **超时不能强杀挂起的脚本 Promise。** 同步 vm timeout 管住死循环，整体计时器会 abort subagent；但脚本自己持有、且忽略 abort 的 pending Promise 可能在工具返回 `isError` 后继续跑。v1 如实记录，不假装已经杀掉。
- **并发无上限。** `parallel()` 会同时启动全部 thunk；几百项的脚本可能按运行时允许的上限启动同样多的 subagent。`maxScriptLength`/`timeoutMs` 是引擎侧唯一限制，没有单次 agent 上限或 token 预算。
- **没有持久化、后台运行、嵌套 workflow 或取消/重连。** 运行只存在于一次工具调用内；脚本不能递归调用 `workflow()`，重启即丢失。
- **旧的 `workflow_steps` 是另一个工具。** 它保留兼容，但与脚本编排无关；新工作应使用 `workflow`。
- **子 agent 失败在脚本里是 reject。** 忘记 `try/catch` 会让整个运行失败，尽管已完成结果仍保留在包络里；这是刻意的（不静默吞）。

## Dev Note

本包刻意让引擎不 import subagent/approval：`WorkflowHooks.runAgent` 是唯一的桥，入口可以用别的执行器复用引擎。真正的 sandbox、单次 agent 上限或持久运行存储属于这里，而不是工具包装层。
