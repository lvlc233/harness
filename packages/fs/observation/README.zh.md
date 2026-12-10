---
description: "记录 harness 读过哪些文件，让 write_file 覆盖已有文件前要求一次新鲜读取。"
kind: "package-reference"
---

# @new-harness/fs-observation

[English](README.md) | 中文

## Summary

`@new-harness/fs-observation` 提供 `ctx.fsObservation`：内存中的文件读取记录。`write_file` 覆盖已有文件前会检查：没读过是 `unread`，读后 mtime/size 变化是 `stale`。新文件不需要先读。它是策略辅助，不是权限边界。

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
import { FsObservationPolicy } from '@new-harness/fs-observation'

new FsObservationPolicy(ctx) // provides ctx.fsObservation
```

存在时 `tool-fs` 自动消费。

## Understand the implementation

`recordRead(path, { mtimeMs, size })` 保存文件戳。`checkWrite(path, current)`：文件不存在返回 `ok`，没有记录返回 `unread`，mtime 或 size 不同返回 `stale`，一致返回 `ok`。`observed()` 返回本会话登记过的全部路径（按首次登记顺序），不做过滤；`@new-harness/present` 的 `files` 状态用它。`tool-fs` 读取时记录、写入前检查；写入成功后重新记录新戳。策略不碰磁盘。

## Further Exploration

- [`@new-harness/tool-fs`](../tool-fs/README.md)——consumer。
- [`@new-harness/fs`](../fs/README.md)——provider seam。
- [`@new-harness/base`](../../bundle/base/README.md)——默认挂载策略。

## Model Experience

### What the model sees

被拦时看到工具错误，要求先读文件（`read "..." before overwriting it`），或提示读后已变化。读过之后写入成功。

### Token effect

错误文本很小；读取文件会把内容带进上下文。

### KV Cache effect

无。

## Known Limitations

- **只在内存。** 重启 harness 后忘记读过什么。
- **只有 `write_file` 遵守。** shell 命令仍可盲写；它们的边界是 shell 工具的审批 + 沙箱门，不是这条策略。
- **不做内容哈希。** mtime+size 相同但内容不同的编辑可能漏掉。
- **不管目录或删除。**
- **不是沙箱或权限检查。**

## Dev Note

这个策略存在，是为了阻止最常见的失败：覆盖一个模型从未读过的文件。它刻意做成 service，宿主可以替换或关闭，而不用改工具。
