---
description: "一次性非交互运行：输入 prompt，输出最终 assistant 文本与会话 id；结束一定释放 harness。"
kind: "package-reference"
---

# @new-harness/headless

[English](README.md) | 中文

## Summary

`@new-harness/headless` 导出 `runOnce(prompt, options)`。它装好 harness，发一条输入，等 idle，返回最终 assistant 文本与会话 id，然后释放。不读终端、不询问、不循环——面向脚本与 CI。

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
import { runOnce } from '@new-harness/headless'

const { text, sessionId } = await runOnce('summarize this repo', {
  cwd: process.cwd(),
})
```

CLI：

```sh
npm run chat -- run "explain the build" --json
```

## Understand the implementation

`runOnce` 校验 prompt，调用 `createHarness(options)`，记下起始 `record.seq`，发送 prompt，等 `whenIdle()`，从该 seq 起找最后一条 `assistant/message` 返回。harness 在 `finally` 里释放，所以失败的一轮也会持久化已写入内容并释放进程。

## Further Exploration

- [`@new-harness/base`](../../bundle/base/README.md)——组装。
- [`@new-harness/sdk`](../../sdk/sdk/README.md)——多轮的有状态客户端。

## Model Experience

### What the model sees

与其它宿主相同的 system prompt、工具与会话；没有交互式提示。

### Token effect

一轮后进程退出。

### KV Cache effect

会话会持久化，之后可用 `--resume` 继续。

## Known Limitations and Deferred Work

- **没有交互。** 没有 `ask_user`；shell 审批默认拒绝。
- **只跑一轮。** 多轮需要 SDK 或再跑一次 `--resume`。
- **不流式输出。** 进程打印最终文本；要结构用 `--json`。
- **没有超时。** provider 卡住会一直占着进程。
- **没有进度显示。** CI 只能在结束时看到 stdout。

## Dev Note

headless 是最小的宿主：它证明 harness 可以脱离终端运行，并给脚本一个稳定的 JSON 结果。
