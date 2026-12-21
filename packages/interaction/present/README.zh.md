---
description: "状态上屏的唯一通道：模型写 `present` 块，目录由状态 owner 现读派生，服务校验并写 session 事件。"
kind: "package-reference"
---

# @new-harness/present

[English](README.md) | 中文

## Summary

`@new-harness/present` 拥有让状态出现在屏幕上的唯一通道。模型在回复里写一段 `<present>…</present>`；loop 把这段从可见正文里剥掉，交给 `ctx.present`。服务按目录校验——状态在不在、形态支不支持——然后为每次 present 记且只记一条事件：接受写 `present/action`，拒绝写 `present/failed`。状态有没有内容不缓存：每次组装都重新问一遍 owner。

它不注册任何工具，因此在所有组织方式里都可用，包括根本没有工具面的 `single`（chat）。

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
// 在宿主行里挂载，早于 agent 创建
const off = mountPresent(ctx, { cwd })

// 或者带自己的状态 owner
mountPresent(ctx, { cwd, owners: [myOwner] })
```

给模型的协议是标记之间的一行 JSON：

```text
<present>{"form":"focused","by":"user","reason":"你要看本会话的文件","blocks":[{"state":"files","params":{}}]}</present>
```

- `form`：`inline`（在对话里长出）、`focused`（接管整屏，对话收成一条可召回的线）、`ambient`（只在边上留一行）。
- `by`：`user` 表示用户要看的；`agent` 表示 agent 自己判断值得看。
- `reason`：一句给用户看的理由。
- `blocks`：一组 `{ state, params }`；没有参数写 `{}`。

服务导出 `PresentSplitter` 与 `parsePresentPayload`：loop 用拆分器把块从模型流里剥出来而不丢正文，服务用解析器校验形状。

## Understand the implementation

**目录。** `PresentService.catalog(sessionId)` 此刻把每个 owner 过一遍 `inspect(context)`。每条带状态 id、标题、可用形态、寿命（`task`：状态结束就收；`session`：会话在就在）以及这一刻有没有内容。内置状态由三个 owner 提供，分别是 `tasks`（持久任务 + 后台作业）、`files`（本会话读过或写过的文件，来自文件观察策略）、`subagents`（在运行的 activation）。没有内容的状态照样可以 present——面板打开后是空态或它真实的读取错误。

**提示词。** `present` hook 以 `order: 60` 运行，每次组装只读每个 owner 一次。状态 id、标题、支持的形态、参数提示和协议写进系统提示词。各状态的 `hasContent` 和可选的 `detail` 随本次请求的 `[Harness context]` 消息发送。owner 的 `inspect()` 抛错时，组装失败。

**执行。** `accept(record, payload)` 检查三件事：状态已注册、形态属于那个状态、块非空。成功时写 `present/action`（`{ by, reason, form, blocks }`）；每块带 owner 声明的寿命、呈现这一刻有没有内容（`hadContent`），`ambient` 还带解析好的一行文本。失败时写 `present/failed`，`error` 是给人看的原因。两者都是普通 record 事件：replay 与 resume 读它们，它们不投影进模型可见历史。

**剥离。** `PresentSplitter.push()` 只返回此刻能显示的正文；它把可能是 `<present>` 开头的尾巴留在缓冲里，块内内容永不外泄。`flush()` 交出剩余正文；没闭合的块记成协议失败，不当成正文。

## Further Exploration

- [`@new-harness/loop`](../../agent/loop/README.md)——从回复流里剥块，在 `assistant/message` 之后调用 `accept()`。
- [`@new-harness/context`](../../core/context/README.md)——目录搭的组装 hook。
- [`@new-harness/record`](../../core/record/README.md)——`present/action` 与 `present/failed` 落在哪。

## Model Experience

### What the model sees

所有模式（含 chat）都能看到 `## 状态上屏（present）` 段。它说明「看下 X」怎么在目录里找、如何按 JSON 协议发起呈现和检查形态。没有内容的状态也可以呈现。每次请求还会为每个状态带一行实时信息，例如 `present files: 有内容（2 个文件）`。

### Token effect

每个 owner 增加一行声明和一行实时信息。实时信息只用于当次请求，不在对话历史中累积。

### KV Cache effect

调用次数、任务数等实时结果变化时，系统提示词保持不变。注册或移除状态会改变目录及其所在的提示词前缀。

## Known Limitations

- **内置三个 owner。** 插件通过 `ctx.present.registerOwner(owner)` 注册状态。例如，[上下文与用量](../../plugin/context-audit/README.zh.md) 注册 `plugin:context-audit`。注册的状态在下一次组装时可见，调用返回的清理函数即可撤销注册。
- **`ambient` 由「有没有那一行渲染器」声明。** `forms` 只列 `inline` 与 `focused`；一个状态写了 `ambient()` 就等于它支持环境形态，`formsOf` 据此派生第三种形态。既不能在 `forms` 里声明 ambient 又没有渲染器，目录文本与拒绝文案也就不会和壳真能画出的东西不一致。
- **这里不管钉住。** 钉住是壳对已上屏块的动作。
- **没有配额。** 一次 present 可以带任意多块，由壳布局。
- **只有 loop 会剥块。** 直接写 `assistant/message` 的其它 driver 要自己用 `PresentSplitter`。

## Dev Note

块在 loop 里解析，不在宿主 HTTP 层：落进 record 的 `assistant/message` 和流式 `loop/delta` 都必须没有协议，等记录写完再解析已经改不回来。服务只校验不决定：不挑状态、不重试、失败时不回头问模型。
