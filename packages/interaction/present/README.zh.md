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
<present>{"form":"focused","by":"user","reason":"你要看用量","blocks":[{"state":"usage","params":{}}]}</present>
```

- `form`：`inline`（在对话里长出）、`focused`（接管整屏，对话收成一条可召回的线）、`ambient`（只在边上留一行）。
- `by`：`user` 表示用户要看的；`agent` 表示 agent 自己判断值得看。
- `reason`：一句给用户看的理由。
- `blocks`：一组 `{ state, params }`；没有参数写 `{}`。

服务导出 `PresentSplitter` 与 `parsePresentPayload`：loop 用拆分器把块从模型流里剥出来而不丢正文，服务用解析器校验形状。

## Understand the implementation

**目录。** `PresentService.catalog(sessionId)` 此刻把每个 owner 过一遍 `inspect(context)`。每条带状态 id、标题、可用形态、寿命（`task`：状态结束就收；`session`：会话在就在）以及这一刻有没有内容。内置 owner：`usage`（record 里的 assistant attempts）、`tasks`（持久任务 + 后台作业）、`files`（本会话读过或写过的文件，来自文件观察策略）、`subagents`（在运行的 activation）。没有内容的状态照样可以 present——面板打开后是空态或它真实的读取错误。

**提示词。** 名为 `present` 的 context hook（`order: 60`）每次组装把目录与协议规则追加到系统提示词，空闲一轮和工具循环看到同一份目录。不注册工具。

**执行。** `accept(record, payload)` 检查三件事：状态已注册、形态属于那个状态、块非空。成功时写 `present/action`（`{ by, reason, form, blocks }`）；每块带 owner 声明的寿命、呈现这一刻有没有内容（`hadContent`），`ambient` 还带解析好的一行文本。失败时写 `present/failed`，`error` 是给人看的原因。两者都是普通 record 事件：replay 与 resume 读它们，它们不投影进模型可见历史。

**剥离。** `PresentSplitter.push()` 只返回此刻能显示的正文；它把可能是 `<present>` 开头的尾巴留在缓冲里，块内内容永不外泄。`flush()` 交出剩余正文；没闭合的块记成协议失败，不当成正文。

## Further Exploration

- [`@new-harness/loop`](../../agent/loop/README.md)——从回复流里剥块，在 `assistant/message` 之后调用 `accept()`。
- [`@new-harness/context`](../../core/context/README.md)——目录搭的组装 hook。
- [`@new-harness/record`](../../core/record/README.md)——`present/action` 与 `present/failed` 落在哪。

## Model Experience

### What the model sees

一段 `## 状态上屏（present）`：每个状态的 id、标题、可用形态与实时内容标记，加上 JSON 协议、「看下 X」怎么在目录里找、空态也可以 present、present 不是工具调用（chat 也能用），以及三项检查。所有模式都有，含 chat。

### Token effect

每次请求约 250–400 字符，随 owner 数量增长。

### KV Cache effect

内容标记随会话变化，system 尾部跨轮不稳定。这是“每次现读、不缓存”的代价。

## Known Limitations

- **内置四个 owner。** 新增状态要在这个包里加 owner 适配器；owner 没有插件协议。
- **`ambient` 由「有没有那一行渲染器」声明。** `forms` 只列 `inline` 与 `focused`；一个状态写了 `ambient()` 就等于它支持环境形态，`formsOf` 据此派生第三种形态。既不能在 `forms` 里声明 ambient 又没有渲染器，目录文本与拒绝文案也就不会和壳真能画出的东西不一致。
- **这里不管钉住。** 钉住是壳对已上屏块的动作。
- **没有配额。** 一次 present 可以带任意多块，由壳布局。
- **只有 loop 会剥块。** 直接写 `assistant/message` 的其它 driver 要自己用 `PresentSplitter`。

## Dev Note

块在 loop 里解析，不在宿主 HTTP 层：落进 record 的 `assistant/message` 和流式 `loop/delta` 都必须没有协议，等记录写完再解析已经改不回来。服务只校验不决定：不挑状态、不重试、失败时不回头问模型。
