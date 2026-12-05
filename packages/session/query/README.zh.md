---
description: "跨会话搜索已保存的 JSONL：按大小写不敏感的字面量（或正则）匹配标题与 user/assistant/tool 文本，返回有界命中和坏行报告。"
kind: "package-reference"
---

# @new-harness/session-query

[English](README.md) | 中文

## Summary

`@new-harness/session-query` 导出 `searchSessions(home, query, options)`。它把 `sessions/*.jsonl` 解析成按 home 懒加载的内存索引，匹配会话 header 的标题与 user/assistant/tool 结果文本，返回 `{ sessionId, title?, matches: [{ seq, type, snippet }], updatedAt?, skippedLines?, error? }`。索引按单个文件的 `mtime + size` 失效：重复查询只 `stat` 文件，只有变化的文件才重新解析。不创建 context/record，索引也从不落盘。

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

两个诊断入口暴露索引：`sessionIndexStats(home)` 返回 `{ home, sessions, parses, reuses }`（解析过多少文件、命中缓存多少次），`clearSessionIndex(home?)` 丢掉一个 home 或全部的索引。

## Understand the implementation

索引按查询需要的顺序（文件 mtime 从新到旧）懒加载、一次一个文件。一次查询做一次 `readdir` 加每个 `sessions/*.jsonl` 一次 `stat`（排序和失效判定都需要），然后对着缓存的文本条目做匹配；只有 `mtime`/`size` 变了的文件才重新读、重新解析，其余复用缓存。目录里消失的会话会从索引移除；命中总数达到 `limit` 后停止，因此有界查询不会为后面的文件建索引。

标题只认会话 header 的 `session.title`；旧 `<id>.meta.json` 旁路标题不读，也没有任何回退。

坏 JSONL 行不会中断搜索：跳过并给该会话结果加 `skippedLines`。整个文件读不了时返回该会话的一条 `{ matches: [], error }` 结果，而不是静默消失；这条错误记录也按同一个 `mtime`/`size` 键缓存（文件一变就重试）。匹配是大小写不敏感的字面子串；`regex: true` 时以 `i` 编译查询。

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

- **索引只在内存里，不落盘。** 每个进程重启后都要重建；进程之间也不共享。
- **没有容量上限。** 每个解析过的会话都把可搜索文本留在内存里；大 home 会一直涨到进程退出（用 `clearSessionIndex()` 清掉）。
- **`mtime + size` 可能漏判同一时间粒度内的等长重写。** 需要时调 `clearSessionIndex(home)` 强制重建。
- **没有相关度排序。** 结果按会话时间与 seq，不按相关性。
- **只搜文本字段。** ID、时间、元数据、图片/附件引用不搜索。
- **摘要近似。** 复杂正则可能让窗口位置偏移；snippet 是单行且有硬上限。
- **坏行只报告数量。** 不返回每一条坏行的行号或内容，避免把损坏文本带进 JSON；需要逐行诊断时直接读文件。
- **标题命中与事件命中共用单会话上限**，`perSession` 很小时标题可能挤掉事件命中。

## Dev Note

本包直接读磁盘格式而不是恢复 record，因为搜索应当便宜且无副作用。坏日志的处理选择“跳过并报告”而不是抛错：一次坏行不应让整个 home 的搜索不可用，但也不能假装它不存在。
