---
description: "持久化的单目标与步骤：goal_set、goal_status、goal_step、goal_clear，存 <home>/goal.json。"
kind: "package-reference"
---

# @new-harness/goal

[English](README.md) | 中文

## Summary

`@new-harness/goal` 在 `<home>/goal.json` 里维护一个当前目标及其有序步骤。四个工具分别替换、展示、更新与清除。步骤用 1-based 下标引用。这个包只维护状态，不驱动轮次，也不会自动继续工作。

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
import { loadGoal, mountGoalTools } from '@new-harness/goal'

mountGoalTools(ctx, { home })
await loadGoal(home)
```

- `goal_set { objective, steps? }`——替换目标，所有步骤从零开始；
- `goal_status {}`——文本摘要；
- `goal_step { index, done? }`——标记一个步骤；
- `goal_clear {}`——删除文件。

## Understand the implementation

状态是 `<home>/goal.json` 上的 `JsonStore`，写入原子。`goal_set` 替换已有目标时保留原 `createdAt`，并重置步骤完成状态。`goal_step` 校验 1-based 下标，`done` 默认 true。`goal_clear` unlink 文件并容忍不存在。格式是紧凑的编号清单。

## Further Exploration

- [`@new-harness/storage`](../../storage/storage/README.md)——原子 JSON 写入。
- [`@new-harness/todo`](../../todo/tool-todo/README.md)——按轮的 todo 列表，更轻的机制。

## Model Experience

### What the model sees

四个工具与一个清单。它能设置计划、勾步骤，并在跨轮、跨会话时重读状态。

### Token effect

目标不会自动注入；模型必须调 `goal_status` 才能看到。工具结果很小。

### KV Cache effect

无。

## Known Limitations and Deferred Work

- **只有一个目标。** 没有目标历史、队列或多项目。
- **不在 system prompt 里。** 模型可能忘记检查。
- **不自动继续。** 勾步骤不会触发工作。
- **没有归属。** 用同一 home 的会话共享这个文件。
- **只有文本步骤。** 没有估时、依赖或负责人。

## Dev Note

goal 是宿主状态，不是 agent 状态：文件在，会话换了也在；它留在 loop 之外，让 loop 保持无策略。
