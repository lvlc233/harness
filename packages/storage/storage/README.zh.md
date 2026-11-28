---
description: "原子 JSON 存储：读取、temp+rename 写入，以及一个带默认值与 update 的小型 JsonStore。"
kind: "package-reference"
---

# @new-harness/storage

[English](README.md) | 中文

## Summary

`@new-harness/storage` 提供 `readJson(path)`、`writeJson(path, value)` 与 `JsonStore`。写入先落到临时文件再 rename 到目标，读者只会看到旧文件或完整的新文件。损坏的 JSON 报错，而不是静默返回空数据。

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
import { JsonStore, readJson, writeJson } from '@new-harness/storage'

await writeJson(path, { count: 1 })
const value = await readJson(path)          // undefined when missing

const store = new JsonStore(path, { count: 0 })
await store.update((current) => ({ count: current.count + 1 }))
```

## Understand the implementation

`readJson` 在 `ENOENT` 时返回 `undefined`，解析失败时抛出带路径的错误。`writeJson` 创建父目录，把 pretty JSON 写到随机临时文件，再 rename 覆盖目标；Windows 上 rename 报 `EEXIST`/`EPERM` 时先 unlink 再重试。`JsonStore` 增加默认值与 `update()` 读改写辅助。

## Further Exploration

- [`@new-harness/settings`](../../settings/settings/README.md)——用本包写 `settings.json`。
- [`@new-harness/session-persistence-jsonl`](../../session/persistence-jsonl/README.md)——追加式会话日志，另一种持久化模型。

## Model Experience

### What the model sees

不看到；存储是宿主基础设施。

### Token effect

无。

### KV Cache effect

无。

## Known Limitations and Deferred Work

- **假设单写者。** temp+rename 是原子的，但并发写仍可能丢更新。
- **没有锁。** 没有文件锁或 compare-and-swap。
- **整文件写。** 大对象整体重写。
- **不做 schema 校验。** 由调用方校验类型。
- **Windows 回退不原子。** unlink+rename 路径有很小的时间空窗。

## Dev Note

这个包存在，是为了让 settings 与将来的 store 共用一条持久化规则，而不是各自重写临时文件逻辑。JSONL 会话仍是追加式，属于另一个问题。
