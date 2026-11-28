---
description: "持久化记忆：<home>/memory.jsonl，提供 memory_add、memory_search、memory_list。"
kind: "package-reference"
---

# @new-harness/memory

[English](README.md) | 中文

## Summary

`@new-harness/memory` 把长期笔记追加到 `<home>/memory.jsonl`，注册 `memory_add`、`memory_search`、`memory_list`。搜索对正文与标签做大小写不敏感的字面匹配，结果新的在前。文件在，笔记就跨会话存在。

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
import { addMemory, loadMemory, mountMemoryTools, searchMemory } from '@new-harness/memory'

await addMemory(home, 'uses pnpm', { tags: ['build'] })
await searchMemory(home, 'pnpm')
mountMemoryTools(ctx, { home })
```

- `memory_add { text, tags? }`；
- `memory_search { query, limit? }`——默认 20，最大 50；
- `memory_list {}`——最新 50 条。

## Understand the implementation

`addMemory` trim 正文、记录时间、追加一行 JSON；标签可选。`loadMemory` 按文件顺序返回合法条目，跳过坏行。`searchMemory` 两边转小写，匹配正文或任一标签，再反转结果让新笔记在前。工具把条目格式化成 `ISO 时间 [标签] 正文`。

## Further Exploration

- [`@new-harness/goal`](../../goal/goal/README.md)——单目标与步骤，计划产物。
- [`@new-harness/tool-session`](../../session/tool-session/README.md)——搜索过去对话，另一个语料。

## Model Experience

### What the model sees

三个工具与紧凑的笔记行。由它决定什么值得记；不会自动注入。

### Token effect

搜索/列表有上限；笔记不进 system prompt。

### KV Cache effect

无。

## Known Limitations and Deferred Work

- **字面搜索。** 没有 embedding、排序或模糊匹配。
- **只追加。** 不编辑、不删除、不去重。
- **不注入。** 模型必须调 `memory_search`；它可能忘记记忆存在。
- **共享 home。** 用同一 home 的会话看到同一批笔记。
- **没有密钥策略。** 用户需要自己避免存 key。

## Dev Note

记忆是纯追加文件，刻意放在 prompt 组装之外：持久化很便宜，而自动注入会让每轮都为模型可能不需要的笔记付费。
