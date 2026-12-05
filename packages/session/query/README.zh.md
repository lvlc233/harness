---
description: "跨会话搜索已保存的 JSONL：按大小写不敏感的字面量（或正则）匹配标题与 user/assistant/tool 文本，返回有界命中和坏行报告。"
kind: "package-reference"
---

# @new-harness/session-query

[English](README.md) | 中文

## Summary

`@new-harness/session-query` 导出 `searchSessions(home, query, options)`。它直接读 `sessions/*.jsonl` 与标题旁路文件，匹配显式标题和 user/assistant/tool 结果文本，返回 `{ sessionId, title?, matches: [{ seq, type, snippet }], updatedAt?, skippedLines?, error? }`。不创建 context/record，也不维护索引。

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

const results = await searchSessions(home, 'needle', { limit: 50 })
// [{ sessionId: 'a', title: 'Alpha', matches: [{ seq: 0, type: 'user', snippet: '…needle…' }], updatedAt }]
```

选项：`limit`（跨会话总命中上限，默认 50）、`perSession`（单会话上限，默认 5）、`snippetLength`（默认 160，限制在 40–1000）、`regex`（默认字面量；正则大小写不敏感）。空查询、非法 `limit` 与非法正则直接抛错。

## Understand the implementation

会话按文件 mtime 从新到旧排序，达到 `limit` 后停止扫描。标题优先读 `<id>.meta.json` 的显式标题，再回落会话 header 的 `session.title`；标题命中是 `{ seq: -1, type: 'title' }`，事件命中按 seq 升序。snippet 把原文压成单行并围绕命中位置截断，长度有界。

坏 JSONL 行不会中断搜索：跳过并给该会话结果加 `skippedLines`。整个文件读不了时返回该会话的一条 `{ matches: [], error }` 结果，而不是静默消失。匹配是大小写不敏感的字面子串；`regex: true` 时以 `i` 编译查询。

## Further Exploration

- [`@new-harness/session-persistence-jsonl`](../persistence-jsonl/README.md)——写入与恢复这些文件。
- [`@new-harness/host-api`](../../host/api/README.md)——`GET /api/sessions/search`。
- [`@new-harness/cli`](../../../apps/cli/README.md)——`sessions search <query>` 与 `search <query>`。

## Model Experience

### What the model sees

不直接看到；CLI/Web 把命中展示给人。结果可被上层工具转成模型上下文，但本包自身不注册工具。

### Token effect

无。

### KV Cache effect

无。

## Known Limitations and Deferred Work

- **没有索引。** 每次查询都扫描所有会话文件；大 home 会慢。
- **没有相关度排序。** 结果按会话时间与 seq，不按相关性。
- **只搜文本字段。** ID、时间、元数据、图片/附件引用不搜索。
- **摘要近似。** 复杂正则可能让窗口位置偏移；snippet 是单行且有硬上限。
- **坏行只报告数量。** 不返回每一条坏行的行号或内容，避免把损坏文本带进 JSON；需要逐行诊断时直接读文件。
- **标题命中与事件命中共用单会话上限**，`perSession` 很小时标题可能挤掉事件命中。

## Dev Note

本包直接读磁盘格式而不是恢复 record，因为搜索应当便宜且无副作用。坏日志的处理选择“跳过并报告”而不是抛错：一次坏行不应让整个 home 的搜索不可用，但也不能假装它不存在。
