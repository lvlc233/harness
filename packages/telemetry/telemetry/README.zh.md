---
description: "可选本地遥测：把 agent 相位/错误与 record 事件追加到 <home>/telemetry.jsonl，并在内存计数。"
kind: "package-reference"
---

# @new-harness/telemetry

[English](README.md) | 中文

## Summary

`@new-harness/telemetry` 挂到一个 context，把 `agent/phase`、`agent/error`、`record/append` 以 JSONL 追加到 `<home>/telemetry.jsonl`。不上传。计数在内存里，写入串行，`flush()` 等队列落盘。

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
import { attachTelemetry } from '@new-harness/telemetry'

const telemetry = attachTelemetry(ctx, { home })
// ... run turns
await telemetry.flush()
console.log(telemetry.counts)
await telemetry.close()
```

CLI：`npm run chat -- --telemetry`。

## Understand the implementation

`attachTelemetry` 订阅三个 context 事件。phase 记录下一相位；error 记录消息；record 记录 record id、事件类型与 seq。写入走 promise 链，顺序与事件一致；`flush()` 等它。`close()` 移除监听并等挂起写入，之后新事件被忽略。

## Further Exploration

- [`@new-harness/base`](../../bundle/base/README.md)——`telemetry` 选项。
- [`@new-harness/cli`](../../../apps/cli/README.md)——`--telemetry` 开关。

## Model Experience

### What the model sees

不看到；遥测不进 prompt，也不暴露工具。

### Token effect

无。

### KV Cache effect

无。

## Known Limitations and Deferred Work

- **只追加 JSONL。** 没有轮转、保留策略或大小上限。
- **只在本地。** 没有 exporter、OTLP 或看板。
- **计数随进程重置。** 不持久化。
- **不过滤 PII。** 错误消息可能带数据。
- **只记 record 事件。** 不含 delta 与 token 用量。

## Dev Note

遥测可选且本地，因为编码 agent 本来就会写不少盘。它是观察者，不是其它包依赖的服务。
