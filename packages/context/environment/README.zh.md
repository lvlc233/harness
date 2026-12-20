---
description: "环境 hook 让系统提示词保持稳定，当前时间随每次请求发送。"
kind: "package-reference"
---

# @new-harness/environment-context

[English](README.md) | 中文

## Summary

`@new-harness/environment-context` 注册 `environment` hook。时区、工作目录与平台写入系统提示词，当前时间随本次请求的 `[Harness context]` 消息发送。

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
import { mountEnvironmentContext } from '@new-harness/environment-context'

const off = mountEnvironmentContext(ctx, {
  cwd: process.cwd(),
  timeZone: 'Asia/Shanghai',
})
off()
```

`now()` 可注入固定时间，测试用。

## Understand the implementation

hook 以 `order: 50` 运行。每次组装时，`environmentText(options)` 返回 `{ system, currentTime }`。hook 将 `system` 追加为 `environment` 段，将 `currentTime` 追加到组装草稿的 `dynamic` 中。两者使用同一个指定时区，缺省取运行环境的时区。平台缺省取 `process.platform`。

## Further Exploration

- [`@new-harness/context`](../../core/context/README.md)——section、hook 与组装。
- [`@new-harness/base`](../../bundle/base/README.md)——除非 `environment: false`，默认挂载。

## Model Experience

### What the model sees

系统提示词中有 `Time zone`、`Working directory` 与 `Platform`。`Current time` 取请求组装时的时间，和其他实时信息一起出现在末条用户问题前。历史以其他角色结尾时，这条消息追加在末尾。

### Token effect

每次请求带三行系统说明与一行时间。时间行不会在对话历史中累积。

### KV Cache effect

时间变化不会改动系统段与更早的历史。时区、目录或平台变化会改变系统段。

## Known Limitations

- 时间按 `en-CA` 格式输出。时区或日期无效时组装失败。
- 时钟提供请求组装时间，不记录用户撰写消息的时刻。
- 此 hook 不提供用户、主机名或 git 分支。

## Dev Note

context 注册表负责合并各个 hook 的实时信息。loop 将实际注入内容写进 `request/snapshot`，回放直接读取当时的时间，不再次读时钟。
