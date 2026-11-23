---
description: "把已保存会话导出为 Markdown：标题、消息、工具调用与工具结果，直接读 JSONL。"
kind: "package-reference"
---

# @new-harness/session-export

[English](README.md) | 中文

## Summary

`@new-harness/session-export` 用 `exportSession(home, sessionId)` 把一个会话导出成 Markdown。它直接读 JSONL 与侧车标题，跳过坏行，渲染 user/assistant 消息、工具调用与工具结果，并带时间戳。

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
import { exportSession } from '@new-harness/session-export'

const { markdown } = await exportSession(home, 'session-...')
```

CLI：

```sh
npm run chat -- export <id>
npm run chat -- export <id> --out session.md
```

## Understand the implementation

session id 会按安全字符集校验。文件必须存在；标题来自 `<id>.meta.json`（如果有）。事件逐行解析；非法 JSON 或缺 `type`/`seq` 的事件跳过。输出以一级标题开头，几行事实，然后每个 user/assistant 消息一节；assistant 的 `toolCalls` 变成 bullet，`tool/result` 变成引用块，`isError` 为真时标 `tool error`。

## Further Exploration

- [`@new-harness/session-query`](../query/README.md)——导出前先搜索。
- [`@new-harness/session-persistence-jsonl`](../persistence-jsonl/README.md)——文件格式。

## Model Experience

### What the model sees

不看到；导出是面向人的产物。

### Token effect

无。

### KV Cache effect

无。

## Known Limitations and Deferred Work

- **只有 Markdown。** 没有 JSON/HTML 导出。
- **没有附件或图片。** 内容都是文本。
- **单个会话。** 没有批量导出或索引。
- **不脱敏。** 消息里的秘密原样导出。
- **部分数据静默丢失。** 坏事件被跳过，不报告。

## Dev Note

导出是文件格式的只读投影，不是 record 回放；只要事件类型还能读，即使 schema 演进也还能用。
