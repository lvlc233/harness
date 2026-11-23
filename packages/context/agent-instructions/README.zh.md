---
description: "读取工作目录及其祖先的 AGENTS.md，按从远到近排序，并限制单文件与总大小。"
kind: "package-reference"
---

# @new-harness/agent-instructions

[English](README.md) | 中文

## Summary

`@new-harness/agent-instructions` 读取工作目录及其祖先目录里的 `AGENTS.md`。返回顺序从最远祖先到工作目录，最近的文件在最后，可以细化前面的约定。单文件与总字节上限避免大型仓库把 system prompt 撑爆。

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
import { formatInstructions, loadInstructions } from '@new-harness/agent-instructions'

const files = await loadInstructions(process.cwd())
const text = formatInstructions(files)
```

`formatInstructions()` 把每个文件包成 `# Instructions from <path>` 加内容，system prompt 里能看到每条规则来自哪里。

## Understand the implementation

`ancestors(cwd, maxDepth)` 一直向上走到根或深度上限，再反转列表。每个候选 `AGENTS.md` 都读取；缺失跳过，空文件忽略，超过 `maxFileBytes`（默认 32 KiB）的文件跳过。累计超过 `maxTotalBytes`（默认 64 KiB）时停止。

## Further Exploration

- [`@new-harness/base`](../../bundle/base/README.md)——把格式化文本注册为 `project-instructions` section。
- [`@new-harness/context`](../../core/context/README.md)——section 排序与插值。

## Model Experience

### What the model sees

base harness prompt 之后的 system section 里的说明文本。每个文件都带路径标签。

### Token effect

文本每一步都会发送；字节上限约束大小。

### KV Cache effect

稳定的说明是缓存前缀的一部分。

## Known Limitations and Deferred Work

- **只认 AGENTS.md。** 不读 `CLAUDE.md`、`.cursorrules` 等约定。
- **只走祖先链。** 工作目录之外的同级或嵌套项目说明不会被读取。
- **没有忽略规则。** 即使任务无关，父仓库的 AGENTS.md 也会被包含。
- **按字节不按 token。** 上限是粗略代理。
- **覆盖靠文本顺序。** 最近的文件在最后，优先级由模型自行理解。

## Dev Note

加载与挂载分开：base 组装决定是否读取说明，context 注册表拥有排序。这样将来的 Web host 用不同 cwd 时还能复用加载器。
