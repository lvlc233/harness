---
description: "让 agent 搜索与列出 harness home 中已保存会话的工具，结果有上限。"
kind: "package-reference"
---

# @new-harness/tool-session

[English](README.md) | 中文

## Summary

`@new-harness/tool-session` 注册 `session_search` 与 `session_list`。搜索读取已保存的 JSONL 会话，返回匹配的会话 id、时间与片段；列表返回最近的会话及标题/预览。两者都限制条数（默认 20，最大 50），且不会恢复或切换当前会话。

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
import { mountSessionTools } from '@new-harness/tool-session'

mountSessionTools(ctx, { home })
```

- `session_search { query, limit? }`——对已保存消息与标题做字面搜索；
- `session_list { limit? }`——最近的会话在前。

## Understand the implementation

`session_search` 交给 `searchSessions(home, query, { limit })`，把每个会话的 `matches` 格式化成 `sessionId  title  time  type:seq` 加压成空白的 snippet；坏行/读失败的结果也会带 `skippedLines`/`error` 显示。`session_list` 交给 `listSessions(home)`，按 limit 截断，输出 `id  updatedAt  title|preview`。limit 接受 1–50 的整数，其它值用默认。工具只读，不碰当前 record。

## Further Exploration

- [`@new-harness/session-query`](../query/README.md)——搜索实现。
- [`@new-harness/session-persistence-jsonl`](../persistence-jsonl/README.md)——会话存储。
- [`@new-harness/cli`](../../../apps/cli/README.md)——面向人的 `sessions`/`search` 命令。

## Model Experience

### What the model sees

紧凑文本行：会话 id、时间、片段或标题。它可以建议用户恢复某个会话，但不能自己切换。

### Token effect

受 limit 约束；每条命中几行。

### KV Cache effect

无。

## Known Limitations and Deferred Work

- **不能恢复。** 模型无法把另一个会话的完整历史载入上下文。
- **字面搜索。** 没有正则、排序或语义搜索。
- **只有片段。** 不返回完整命中消息。
- **没有访问控制。** home 里的任何会话都可搜。
- **同步扫文件。** home 很大时搜索会变慢。

## Dev Note

这是只读的回忆面，刻意弱于 resume：agent 能指向先前工作，但不会静默继承另一段历史。
