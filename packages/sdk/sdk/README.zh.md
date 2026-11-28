---
description: "程序化客户端：createClient({...}) 提供 run(prompt)、流式事件、session id 与 close()，底层仍是 createHarness。"
kind: "package-reference"
---

# @new-harness/sdk

[English](README.md) | 中文

## Summary

`@new-harness/sdk` 把 `createHarness` 包成一个小型程序化客户端。`createClient(options)` 返回 `{ sessionId, run(prompt), close() }`；`onEvent` 收到 `delta`、`tool`、`tool-result`、`done` 事件。SDK 不拥有组装：服务、工具、会话与持久化都来自 `@new-harness/base`。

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
import { createClient } from '@new-harness/sdk'

const client = await createClient({
  cwd: process.cwd(),
  onEvent: (event) => {
    if (event.type === 'delta') process.stdout.write(event.text)
  },
})

const answer = await client.run('hello')
await client.close()
```

`run()` 等这一轮进入 idle，返回本轮最后一条 `assistant/message`。

## Understand the implementation

客户端只订阅一次 `loop/delta` 与 `record/append`，发出 SDK 事件；`run()` 记下当前 `record.seq`，发送输入，等 `whenIdle()`，再从该 seq 起找最后的 assistant 文本。`close()` 移除监听并释放 harness；第二次调用是 no-op。关闭后 `run()` 或空输入都会 reject。

## Further Exploration

- [`@new-harness/base`](../../bundle/base/README.md)——客户端背后的组装。
- [`@new-harness/loop`](../../agent/loop/README.md)——发出增量的轮次循环。

## Model Experience

### What the model sees

与 CLI 相同的 system prompt、历史与工具；SDK 只是另一个宿主，不是另一个模型。

### Token effect

同一会话下与 CLI 相同。

### KV Cache effect

取决于 preset 与环境设置，与 SDK 无关。

## Known Limitations and Deferred Work

- **一次一轮。** `run()` 并发不安全。
- **没有按轮取消。** 目前只能 `close()`；还没有 `cancel()`。
- **只有文本。** 工具调用与结果只是事件，不作为返回值。
- **没有恢复辅助。** 通过 `HarnessOptions` 传 `sessionId`/`resume`。
- **刻意很薄。** 更深的能力属于 `base` 或某个宿主。

## Dev Note

SDK 存在，是为了让嵌入方不必直接 import `base` 并重写轮次簿记。它保持门面：需要新组装的能力应进 `base`，而不是这里。
