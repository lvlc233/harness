---
description: "在 stdio 上跑 JSON-RPC 2.0 的 createHarness：run/cancel/shutdown 三个方法、event 通知、固定错误码表，shutdown 与 EOF 都会释放 harness。"
kind: "package-reference"
---

# @new-harness/sdk-rpc

[English](README.md) | 中文

## Summary

`@new-harness/sdk-rpc` 是 harness 的进程边界：一个在 stdio 上说 NDJSON 的 JSON-RPC 2.0 server，让编辑器、测试运行器或另一个进程无需在进程内 import SDK 也能驱动同一个会话。`createRpcServer({ input, output, harnessOptions })` 只组装一次 `@new-harness/base`，先发一条 `ready` 通知，然后应答 `run`（带 `event` 通知）、`cancel` 与 `shutdown`。输出流上只有协议 JSON，诊断一律走 stderr。同一时刻只允许一个 run：并发 `run` 直接拿 `-32001`，不排队。`shutdown` 与 stdin EOF 都会释放 harness。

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
import { createRpcServer } from '@new-harness/sdk-rpc'

const server = await createRpcServer({
  input: process.stdin,
  output: process.stdout,
  harnessOptions: { home: '.harness', cwd: process.cwd() },
})
await server.closed        // harness dispose 完成、输出关闭后 resolve
```

CLI：

```sh
new-harness rpc --home .harness --cwd ./project
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"run","params":{"prompt":"hello"}}' | new-harness rpc --home .harness
```

传输是 stdio 上的 NDJSON：每行一条 JSON-RPC 2.0 消息，以 `\n` 结尾（接受 `\r\n`）；行首的 UTF-8 BOM 被忽略。stdout 只写协议，warning、profile 诊断与错误都走 stderr。

server 在读取任何输入之前先发且只发一条 `ready` 通知：

```json
{"jsonrpc":"2.0","method":"ready","params":{"sessionId":"session-...","home":".harness"}}
```

方法：

| 方法 | 参数 | 结果 | 结果前的事件 |
|---|---|---|---|
| `run` | `{ "prompt": string }`（非空） | `{ "content": string, "sessionId": string }`；被取消时 `{ "cancelled": true }` | `event` 通知 |
| `cancel` | `{}` | `{ "cancelled": boolean }`——是否真的有一个 run 在跑 | 无 |
| `shutdown` | `{}` | `{ "ok": true }`，随后输出关闭 | 无 |

没有 `id` 的消息是通知：照常执行但从不回复。JSON-RPC 的批量数组被拒绝（`-32600`）：一行就是一条消息。

`event` 通知的参数是下面之一：

| 事件 | 时机 |
|---|---|
| `{ "type": "delta", "text": string }` | 模型流式吐出一段正文 |
| `{ "type": "tool", "name": string }` | 本步请求了一个工具（只给名字，参数不进协议） |
| `{ "type": "tool-result", "content": string, "isError": boolean }` | 工具返回 |
| `{ "type": "error", "message": string }` | 本 run 失败；随后响应是 `-32000` |
| `{ "type": "done" }` | 本 run 收尾；响应带最终 `content` |

成功的 `run` 在结果之前发 `done`。被取消的 run 既不发 `done` 也不发 `error`：它回 `{ "cancelled": true }`，下一个 `run` 正常执行。

错误码是固定的；客户端按数字匹配，不解析文本：

| 码 | 含义 |
|---|---|
| `-32700` | 这一行不是合法 JSON；响应 `id` 为 `null` |
| `-32600` | 不是 JSON-RPC 2.0 请求：行不是对象、`jsonrpc` 不是 `"2.0"`、缺 `method`、`id` 不可用 |
| `-32601` | 未知方法 |
| `-32602` | 参数不对（`run` 没有非空 `prompt`） |
| `-32000` | run 失败（模型、工具或持久化错误） |
| `-32001` | 已有 run 在执行 |

顺序是稳定的：`ready` 在最前，然后是一个 run 的 `event` 通知（按到达顺序），最后是这个 run 的响应。并发请求各占一行，不会在 JSON 值内部交错。

发 `shutdown` 或关闭 stdin 之前先等 `run` 的响应：这两者都会中止在飞的 run 并停止读取，之后就没人应答了。

## Understand the implementation

`createRpcServer()` 用 `createHarness()` 装好 harness，订阅 `loop/delta`、`record/append`（assistant 的工具调用与 `tool/result`）与 `agent/error`，再在输入流上起读取循环。读取用 `StringDecoder`，跨 chunk 拆开的多字节字符仍能还原；按 `\n` 切行，每行同步派发。需要等待的请求（`run`）放在后台跑：正因如此，`cancel` 才能在轮次进行中被读到。每次写都是一行 `JSON.stringify`；写失败或输出已关闭时直接丢弃，不让异常打进读取循环。

`run` 记下 `harness.record.seq`，投递 prompt，等 `whenIdle()`，再从该 seq 之后的事件里取最后一条 `assistant/message.content`——这与 `@new-harness/sdk`、`@new-harness/headless` 同一条推导，三个宿主对“最终文本”的定义因此一致。有 `cancel` 待处理时的 rejection 变成 `{ cancelled: true }`；其它 rejection 变成一条 `error` 通知加 `-32000`。`agent/error` 也产生 `error` 通知，`errorNotified` 标记保证同一次失败不被报两遍。

`shutdown` 与 EOF 收在同一条幂等的 `release()` 上：退订、停输入、`harness.dispose()`、关输出。`closed` 在之后 resolve；`dispose()` reject 时 `closed` 也 reject。`runStdioRpc()` 是同一个 server 跑在 `process.stdin`/`process.stdout` 上，并把 `SIGINT`/`SIGTERM` 也接到 `dispose()`：客户端被杀掉时 harness 仍然释放。

审批缺省拒绝：server 总会给 `createHarness` 传一个 `approve`——调用方给了 `harnessOptions.approve` 就用它，否则用返回 `false` 的函数。CLI 的 `--yes` 映射成始终放行的审批函数。

## Further Exploration

- [`@new-harness/base`](../../bundle/base/README.md)——每个 run 背后的同一套组装。
- [`@new-harness/sdk`](../sdk/README.md)——同一客户端在进程内的形态。
- [`@new-harness/headless`](../../host/headless/README.md)——给脚本用的同样“一轮”形状。
- [`@new-harness/cli`](../../../apps/cli/README.md)——`rpc` 命令。

## Model Experience

### What the model sees

与任何其它宿主完全相同：同一 profile、同一会话的 system prompt、历史与工具。协议是传输层，不是第二个 agent。

### Token effect

同一会话、同一 profile 下与 `chat`/`sdk` 相同。

### KV Cache effect

不变：server 只持有同一个会话，按顺序追加轮次。拼接 `delta` 文本是展示，不是第二次请求。

## Known Limitations and Deferred Work

- **一次只跑一个 run。** 前一个在飞时第二个 `run` 直接 `-32001`，没有队列。
- **没有交互审批。** 不注册 `ask_user`，shell 命令缺省拒绝（CLI 用 `--yes` 放行）。协议里没有回答审批的通道。
- **线上只有文本。** 正文增量、工具名与工具结果文本过线；assistant 图片块与工具内容块不转发。
- **没有单条消息上限。** 一行整条读进内存，超长 prompt 就是超长一行。
- **shutdown 不优雅。** `shutdown` 与 EOF 中止在飞的 run 而不是跑完；请在 run 响应之后再发。
- **早到的请求要等。** 读取循环在 harness 装好之后才启动，所以立刻写入的客户端是在等 `ready`，不会失败。
- **不重载会话。** 与 CLI REPL 不同，改 `profile.json` 不会重建 harness，只能重启 server。
- **没有帧恢复。** JSON 字符串里丢了一行无法检测：流是行导向的，这属于协议约定。

## Dev Note

做这个包是因为 SDK 只在进程内：住在别的 runtime 里的调用方需要一个线上边界，而每个宿主各造一套正是宿主分叉的来源。组装复用 `base`，通知沿用 SDK 的事件词汇；错误码固定，因为客户端只认数字，不认文本。
