---
description: "宿主当前 harness 的管理：打开、切换与释放会话。"
kind: "package-reference"
---

# @new-harness/host-sessions

[English](README.md) | 中文

## Summary

`@new-harness/host-sessions` 持有宿主的当前 `Harness`。`SessionHost` 接受 `create(sessionId?)` 工厂与可选初始 harness；`switch()` 先释放旧 harness 再打开另一个；`dispose()` 释放当前。它没有 HTTP、UI 或组装逻辑。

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
import { SessionHost } from '@new-harness/host-sessions'

const host = new SessionHost({
  initial,
  create: (sessionId) => createHarness({ sessionId }),
})
await host.switch('other')
host.active.sessionId
await host.dispose()
```

## Understand the implementation

`switch` 用 `opening` promise 串行化并发调用。它先清空 `current`、释放旧 harness，再 await `create`。create 失败后没有 active harness，调用方必须处理 rejection。没有打开时 `active` 抛错。宿主不自己列会话或恢复；`sessionId` 如何映射到存储由宿主的工厂决定。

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

## Known Limitations and Deferred Work

- **只有一个 active harness。** 没有内存中的并发会话。
- **切换即释放。** 进行中的工作必须由调用方先拒绝。
- **没有会话元数据。** 列表属于持久化/API。
- **不缓存。** 重新打开会新建 harness。
- **失败不恢复。** create 失败后宿主为空。

## Dev Note

这个包存在，是为了不把多会话逻辑塞回 Web server。它是最小的状态机，让 `POST /api/session` 安全：先释放再打开，同一时刻只切换一次。
