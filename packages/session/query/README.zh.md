---
description: "跨会话搜索已保存的 JSONL：匹配 user、assistant、tool 结果文本与显式标题，支持字面量与正则。"
kind: "package-reference">
---

# @new-harness/session-query

[English](README.md) | 中文

## Summary

`@new-harness/session-query` 导出 `searchSessions(home, query, options)`。它直接读 `sessions/*.jsonl` 与旁路元数据，匹配 user/assistant/tool 结果文本及显式标题，返回会话 id、标题、来源、seq、摘要与文件时间。不创建 context/record，也不维护索引。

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
import { searchSessions } from '@new-harness/session-query'

const hits = await searchSessions(home, 'needle', { regex: false, limit: 50 })
```

每条命中是 `{ sessionId, title?, kind, seq, excerpt, updatedAt }`，`kind` 为 `user`、`assistant`、`tool` 或 `title`。

## Understand the implementation

会话按文件 mtime 从新到旧排序。每个文件用旁路 `<id>.meta.json` 取标题，用 JSONL 行取事件；坏行跳过。默认匹配是大小写不敏感的字面子串；`regex: true` 时以 `i` 编译查询。摘要保留命中前后约 50/70 个字符并压成一行。上限分别作用于单会话与总数。

## Further Exploration

- [`@new-harness/session-persistence-jsonl`](../persistence-jsonl/README.md)——写入与恢复这些文件。
- [`@new-harness/cli`](../../../apps/cli/README.md)——提供 `search <query>`。

## Model Experience

### What the model sees

不直接看到；CLI 把命中展示给人。将来可以有工具把同样结果交给模型。

### Token effect

无。

### KV Cache effect

无。

## Known Limitations and Deferred Work

- **没有索引。** 每次查询都扫描所有会话文件。
- **没有排序。** 命中按会话时间、事件顺序，不按相关度。
- **只搜文本字段。** ID、时间、元数据不搜索。
- **摘要近似。** 复杂正则可能让窗口位置偏移。
- **没有分页。** 只有总数与单会话上限。

## Dev Note

本包直接读磁盘格式而不是恢复 record，因为搜索应当便宜且无副作用。需要完整历史语义时，走持久化恢复。
