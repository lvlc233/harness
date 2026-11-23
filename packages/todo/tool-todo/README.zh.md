---
description: "给 agent 的待办工具：todo_write 整体替换清单，todo_read 读回，状态用 pending/in_progress/completed 标记。"
kind: "package-reference"
---

# @new-harness/tool-todo

[English](README.md) | 中文

## Summary

`@new-harness/tool-todo` 注册 `todo_write` 与 `todo_read`。清单只活在当前挂载的内存里：`todo_write` 整体替换，`todo_read` 返回同样的格式化文本。条目是 `{ content, status }`，状态为 `pending`、`in_progress`、`completed`；最多 50 条。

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
import { Context } from 'cordis'
import ToolRegistry from '@new-harness/tools'
import { mountTodoTools } from '@new-harness/tool-todo'

const ctx = new Context()
await ctx.use(ToolRegistry)
mountTodoTools(ctx)
```

模型看到的工具：

- `todo_write { todos }`——整体替换；
- `todo_read {}`——当前清单。

## Understand the implementation

`todo_write` 校验每个条目，拒绝空内容与未知状态，并限制 50 条。清单用 `[ ]`、`[~]`、`[x]` 标记；空清单显示 `(empty todo list)`。状态由闭包持有，卸载工具即丢弃。

## Further Exploration

- [`@new-harness/tools`](../../core/tools/README.md)——声明与执行。
- [`@new-harness/base`](../../bundle/base/README.md)——默认挂载这些工具。

## Model Experience

### What the model sees

两个工具与一份紧凑清单。状态变化靠重写整个清单，没有逐条编辑。

### Token effect

每次读/写都返回清单；最多 50 条。

### KV Cache effect

无。

## Known Limitations and Deferred Work

- **只在内存。** 恢复会话不会带回清单。
- **整体替换。** 没有新增/删除/更新单条的操作。
- **不做调度。** 待办只是笔记，没有东西执行它们。
- **没有 owner 或 id。** 同一 context 里的两个 agent 会共享同一份清单。
- **没有 UI。** 宿主只能看到 tool 结果。

## Dev Note

工具是闭包持有清单，而不是 service，因为暂时没有别的消费者。持久化应该属于会话元数据，而不是这个包。
