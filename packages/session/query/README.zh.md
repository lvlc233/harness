---
description: "跨会话搜索已保存的 JSONL：逐行流式扫描每个会话文件，按大小写不敏感的字面量（或正则）匹配标题与 user/assistant/tool 文本，返回有界命中和坏行报告。"
kind: "package-reference"
---

# @new-harness/session-query

[English](README.md) | 中文

## Summary

`@new-harness/session-query` 导出 `searchSessions(home, query, options)`。会话文件 `sessions/*.jsonl` 是唯一数据源：每次搜索逐行流式扫描候选文件，只解析 `user/message`、`assistant/message`、`tool/result` 三类文本事件（以及 header 标题），再对文本做匹配。返回 `{ sessionId, title?, matches: [{ seq, type, snippet }], updatedAt?, skippedLines?, error? }`，不建索引也不缓存——不写盘，调用结束不留状态。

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
import { searchSessions } from '@new-harness/session-query'

const results = await searchSessions(home, 'needle', { limit: 50 })
// [{ sessionId: 'a', title: 'Alpha', matches: [{ seq: 0, type: 'user', snippet: '…needle…' }], updatedAt }]
```

选项：`limit`（跨会话总命中上限，默认 50）、`perSession`（单会话上限，默认 5）、`snippetLength`（默认 160，限制在 40–1000）、`regex`（默认字面量；正则大小写不敏感）。空查询、非法 `limit` 与非法正则直接抛错。

## Understand the implementation

会话按文件 `mtime` 从新到旧排序。每个会话开一个读流、用 `readline` 逐行走：第一行是 header，只取 `session.title`；其余非空行先看行首的 `"type"` 前缀（事件行里它落在前 80 个字符内），只有三类消息事件才做 `JSON.parse`。`request/header`、`request/snapshot`、`assistant/attempt`、`turn/start`、`step/*` 等生命周期行，只要类型前缀与结尾的 `}` 表明是完整事件，就直接跳过、不解析。

扫描在 `limit` 处停止：会话从新到旧扫，总命中数达到 `limit` 后剩下的文件不再打开。会话内标题命中排最前（`seq: -1`），事件命中按文件顺序（seq 升序），两者共用 `perSession` 上限。

标题只认会话 header 的 `session.title`；没有元数据旁车文件。坏 JSONL 行不会中断搜索：跳过并给该会话结果加 `skippedLines`。整个会话文件读不了时返回该会话的一条 `{ matches: [], error }` 结果，而不是静默消失。匹配是大小写不敏感的字面子串；`regex: true` 时以 `i` 编译查询。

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

## Known Limitations

- **每次搜索都重新读一遍被扫到的会话文件。** 没有索引也没有缓存：成本是访问到的文件里抽出的文本量，访问范围只由 `limit` 与文件顺序决定。
- **生命周期行仍会作为一行读进内存。** 只是不解析；只有 header 与三类消息事件会变成对象。
- **仍以 `}` 结尾的损坏生命周期行会被跳过且不计入坏行。** 截断行与非事件行会解析一次并在 `skippedLines` 里计数。
- **没有相关度排序。** 结果按会话时间与 seq，不按相关性。
- **只搜文本字段。** ID、时间、元数据、图片/附件引用不搜索。
- **摘要近似。** 复杂正则可能让窗口位置偏移；snippet 是单行且有硬上限。
- **坏行只报告数量。** 不返回每一条坏行的行号或内容，避免把损坏文本带进 JSON；需要逐行诊断时直接读文件。
- **标题命中与事件命中共用单会话上限**，`perSession` 很小时标题可能挤掉事件命中。

## Dev Note

搜索是会话文件的只读投影：两次调用之间不留任何派生状态，所以两次搜索之间被改过或删掉的会话，下一次看到的就是磁盘上的当前样子。按类型前缀跳过生命周期行，把大块 `request/snapshot` 挡在 `JSON.parse` 外面，同时不改变哪些文本可被搜索；坏日志的处理选择“跳过并报告”而不是抛错：一次坏行不应让整个 home 的搜索不可用，但也不能假装它不存在。
