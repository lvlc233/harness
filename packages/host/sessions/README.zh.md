---
description: "宿主当前 harness 的管理：打开、切换与释放会话。"
kind: "package-reference"
---

# @new-harness/host-sessions

[English](README.md) | 中文

## Summary

`@new-harness/host-sessions` 持有宿主的当前 `Harness`。`SessionHost` 接受 `create(target)` 工厂与可选初始 harness；`switch()` 复用已打开的会话，否则新建；`dispose()` 释放全部已打开 harness。目标可以带 `mode`（Agent 模式 id），由工厂在**创建**会话时应用。它没有 HTTP、UI 或组装逻辑。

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
import { SessionHost } from '@new-harness/host-sessions'

const host = new SessionHost({
  initial,
  create: (target) => createHarness(target),
})
await host.switch('other')
host.active.sessionId
await host.dispose()
```

## Understand the implementation

`switch` 用 `opening` promise 串行化并发调用。目标会话已打开时只切换 active id；否则 await `create`、存入 map 并设为 active。create 失败时保留之前的 active。`switch` 目标上的 `mode` 仍是创建时的选择，不是热切换：对已打开的会话传不同模式会抛错。运行中换模式走 `switchMode(sessionId, mode)`：释放已打开的 harness，用同一个 sessionId 和新模式重新创建，会话数据继续，能力组织改变。目标模式就是当前模式时不重建 harness，但 `commit` 仍然要跑——pin 这类元数据是独立的事实，不能因为模式没变就丢掉。调用方负责保证当前没有在跑的一轮。`get(id)` 返回已打开会话但不改变 active。没有打开时 `active` 抛错。宿主不自己列会话或恢复；`sessionId` 如何映射到存储由宿主的工厂决定。

## Further Exploration

- [`@new-harness/host-api`](../api/README.md)——使用 harness getter 与 switch 回调。
- [`apps/web`](../../../apps/web/README.md)——把 `SessionHost` 接到 `POST /api/session`。
- [`@new-harness/base`](../../bundle/base/README.md)——harness 工厂。

## Model Experience

### What the model sees

不看到；切换会替换 harness 与会话，新一轮看到新的历史。

### Token effect

每个会话有自己的模型历史与压缩预算。

### KV Cache effect

切换会改变 system prompt 与历史，前缀随之改变。

## Known Limitations

- **只有一个 active id。** 可以同时打开多个 harness，但单 active API 只使用一个。
- **切换不取消轮次。** 进行中的工作必须由调用方拒绝；API 的 `x-session-id` 头只选择 harness，不取消它的运行。
- **没有会话元数据。** 列表属于持久化/API。
- **不缓存。** 重新打开会新建 harness。
- **失败不恢复。** create 失败后宿主为空。

## Dev Note

这个包存在，是为了不把多会话逻辑塞回 Web server。它保留已打开的 harness，让切回旧会话时不用重建历史。
