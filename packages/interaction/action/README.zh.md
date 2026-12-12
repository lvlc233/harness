---
description: "轮内发起能力动作的唯一通道：模型写 <action> 块，目录由能力清单派生，服务校验、执行并写会话事件。"
kind: "package-reference"
---

# @new-harness/action

[English](README.md) | 中文

## Summary

`@new-harness/action` 拥有「模型在轮内发起一个能力动作」的通道。模型在回复里写 `<action>{"action":"<id>","args":{…}}</action>`；loop 把块从可见正文里剥掉，交给 `ctx.action`。服务检查四件事——动作存在、`authority` 含 `model`、不需要用户确认、参数满足 input schema——然后通过宿主的能力运行时执行。执行之前先提交一条 `action/started`（外部副作用不可回滚，触发它的那条事件必须先成立），成功与失败各写成一条记录事件（`action/result` / `action/failed`），对话里因此始终能看到发生了什么；恢复时看到 `action/started` 却没有结果，就知道这次执行的结果未知。

它不注册工具，所以每种组织方式都能用，包括根本没有工具面的 `single`（chat）。它从不替模型确认：需要确认的动作在执行之前就被拒绝，并留一条可见的失败说明。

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
// 挂在 harness 的 context 上，带上宿主的能力事实
const off = mountAction(ctx, { host })

// 模型侧协议是标记里的一行 JSON
<action>{"action":"harness.notes.search","args":{"query":"设计稿"}}</action>
```

- `action`：目录里的动作 id。
- `args`：对象；没有参数就写 `{}`。它必须满足动作的 input schema。

服务导出 `ActionSplitter` 与 `parseActionPayload`；loop 用拆分器从模型流里剥块、不丢块外的一个字符，服务用解析器做形状校验。

## Understand the implementation

**目录。** `ActionService.catalog()` 从 `host.actions()` 里筛出 `authority` 含 `model` 的项。宿主从 capability manifest 派生这份清单（id、标题、说明、input schema、示例）；服务自己不加载、也不缓存能力。

**提示词。** 名为 `action` 的 context hook（`order: 61`）在每次组装时把目录与协议规则追加到 system prompt，chat 与工具循环看到的是同一份目录。文本明确告诉模型：结果只出现在宿主的执行记录里，正文不要复述或猜测结果。

**执行。** 协议不合法、动作不存在、动作不能由模型发起、动作需要用户确认、参数不满足 schema、或宿主执行抛出时，`accept(record, payload)` 写 `action/failed`；否则先提交 `action/started`，再等 `host.execute(recordId, actionId, args)` 完成，写 `action/result`，内容是 `{ action, title, args, receipt?, result? }`。`action/started` 提交失败时动作不执行，直接上抛——不能把它当成执行失败写进 `action/failed`。两者都是普通 record 事件：replay 与 resume 读它们，它们不投影进模型可见历史。

**拆分。** `ActionSplitter.push()` 只返回可以显示的文本；它把末尾可能是 `<action>` 开头的一部分留在缓冲里，块内内容从不流出。`flush()` 交出剩余正文，未闭合的块变成协议失败，而不是可见文本。

**确认边界。** 服务从不调用 `confirm`，也不伪造 gesture。`confirmation` 不是 `none` 的动作在执行之前就被拒绝；失败文本让用户去扩展里确认。

## Further Exploration

- [`@new-harness/capability-runtime`](../../capability/runtime/src/index.ts) —— 宿主接进来的 manifest、invoke 路径与参数校验（另见 [docs/能力系统设计.md](../../../docs/能力系统设计.md)）。
- [`@new-harness/loop`](../../agent/loop/README.md) —— 从回复流里剥块，并在 `assistant/message` 之后结算。
- [`@new-harness/record`](../../core/record/README.md) —— `action/result` 与 `action/failed` 落在哪。
- [`@new-harness/host-api`](../../host/api/README.md) —— 把两种 record 事件映射成 `action` / `action-failed` SSE 事件。

## Model Experience

### What the model sees

一段 `## 能力动作（action）`：每个模型可发起的动作的说明、input schema 与示例，加上 JSON 协议、它不是工具调用，以及四条边界——结果只在执行记录里、失败不重试也不换动作、需要确认的动作不会由 agent 执行、目录外的 id 直接失败。没有可发起动作时，这一段直说没有，并让模型不要写块。

### Token effect

每个请求约 200–400 字符，随模型可发起动作的数量增长。

### KV Cache effect

能力集合不变时目录稳定，所以同一个 harness 的后续轮次不会让 system 尾部抖动。

## Known Limitations

- **结果不回灌模型历史。** `action/result` 不投影进下一次请求；模型要等这一轮结束后才能看到可见记录。它的正文因此可能不知道结果，提示词因此明确让它不要复述结果。
- **每个驱动只有一个入口。** 只有 loop 会剥块并结算；别的驱动要自己用 `ActionSplitter`。
- **执行归宿主。** 服务不认识能力；没有宿主注入的 `ActionHost` 就没有目录、也没有执行。
- **没有撤销界面。** 结果里只有回执与结果 JSON；撤销仍是一条用户可发起的动作。

## Dev Note

校验放在这里而不只放在 `invoke()`，是因为失败必须在对话里可见，而且必须在创建 pending 确认之前发生。参数规则本身没有第二份实现：宿主传进来的就是运行时用的同一个 `validateActionArgs`。loop 在 `assistant/message` 之后、`step/end` 之前结算动作，replay 因此看到与流一致的顺序。
