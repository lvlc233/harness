---
description: "组装 hook：每轮把当前时间、时区、工作目录与平台追加到 system prompt。"
kind: "package-reference"
---

# @new-harness/environment-context

[English](README.md) | 中文

## Summary

`@new-harness/environment-context` 注册名为 `environment` 的 assembly hook。每次组装都向 system prompt 追加四行：当前时间（按指定时区格式化）、时区、工作目录、平台。不写磁盘；文本每轮重新计算。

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
import { mountEnvironmentContext } from '@new-harness/environment-context'

const off = mountEnvironmentContext(ctx, {
  cwd: process.cwd(),
  timeZone: 'Asia/Shanghai',
})
off()
```

`now()` 可注入固定时间，测试用。

## Understand the implementation

hook 以 `order: 50` 运行，返回新的 assembly：原 `system` 后接环境文本，并追加一个 order 50 的 `environment` section。时间用 `Intl.DateTimeFormat('en-CA', { dateStyle: 'medium', timeStyle: 'long' })` 格式化。时区默认取运行环境；平台默认 `process.platform`。

## Further Exploration

- [`@new-harness/context`](../../core/context/README.md)——section、hook 与组装。
- [`@new-harness/base`](../../bundle/base/README.md)——除非 `environment: false`，默认挂载。

## Model Experience

### What the model sees

每轮 system prompt 末尾多四行，回答“现在几点”“我在哪”，不需要工具调用。

### Token effect

每轮约 100 字符。

### KV Cache effect

时间变化会使 system prompt 尾部的缓存前缀失效；在意前缀缓存时可用 `environment: false` 关闭。

## Known Limitations and Deferred Work

- **没有语言选择。** 无论对话语言，格式都是英文。
- **轮次之间不更新。** 时间在组装时采样。
- **缓存成本。** 时间戳让 system 前缀无法完全稳定。
- **没有其它环境信息。** 没有用户、主机名、git 分支。
- **顺序靠后。** order 更高的 hook 在它之后运行。

## Dev Note

它是 hook 而不是 section，因为值每轮都在变。保持 hook 形态，context 注册表仍然是 prompt 组装的唯一所有者。
