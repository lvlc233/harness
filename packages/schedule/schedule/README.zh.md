---
description: "一次性定时 prompt：schedule_create、schedule_list、schedule_cancel；到点投递到 agent 收件箱。"
kind: "package-reference"
---

# @new-harness/schedule

[English](README.md) | 中文

## Summary

`@new-harness/schedule` 通过 `mountScheduleTools(ctx, { agent })` 注册 `schedule_create`、`schedule_list`、`schedule_cancel`。每个计划是一次性定时器：到点把 prompt 以 `source: 'schedule'` 投递到 agent 收件箱。定时器在内存里，工具卸载时清空。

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
import { mountScheduleTools } from '@new-harness/schedule'

mountScheduleTools(ctx, { agent })
```

- `schedule_create { prompt, afterSeconds }`——延迟 0.1–86400 秒，返回 `{ id, prompt, dueAt }`；
- `schedule_list {}`——待触发计划；
- `schedule_cancel { id }`——触发前取消。

## Understand the implementation

延迟校验后换算成毫秒，用 `setTimeout` 保存。触发时从两张表移除，并在 `try` 里调用 `agent.send({ content, source: 'schedule' })`，agent 已释放则静默丢弃。`schedule_list` 只显示待触发项；取消或已触发的都消失。卸载 disposer 清理剩余定时器。

## Further Exploration

- [`@new-harness/jobs`](../../jobs/jobs/README.md)——后台命令，另一种延迟工作。
- [`@new-harness/base`](../../bundle/base/README.md)——agent 创建后挂载这些工具。

## Model Experience

### What the model sees

三个工具。创建返回 JSON；提醒稍后作为普通 user 消息（source `schedule`）到达，模型按普通输入处理。

### Token effect

每次安排一次工具调用；提醒是正常一轮。

### KV Cache effect

提醒像普通 user 消息一样追加到历史。

## Known Limitations and Deferred Work

- **只在内存。** 重启丢失待触发计划。
- **一次性。** 没有重复或 cron。
- **没有投递确认。** 模型无法知道提醒是否触发。
- **没有时区输入。** 延迟是相对秒数。
- **只服务一个 agent。** 所有计划都投给挂载时传入的 agent。

## Dev Note

调度是一个小定时器注册表，不是调度服务：它让 agent 能延迟一条 prompt，而不需要宿主 cron。持久化是另一个问题。
