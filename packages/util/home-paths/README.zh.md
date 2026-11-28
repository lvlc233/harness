---
description: "home-paths 的路径约定：解析 HARNESS_HOME、sessions 目录与单个会话的 JSONL 文件。"
kind: "package-reference"
---

# @new-harness/home-paths

[English](README.md) | 中文

## Summary

`@new-harness/home-paths` 解析 harness home 及其下的路径。默认 home 是当前工作目录下的 `.harness`；`HARNESS_HOME` 可以覆盖，相对覆盖值按当前目录解析。本包只算路径，不创建目录、不碰文件。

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
import { harnessPaths, resolveHarnessHome, sessionFile } from '@new-harness/home-paths'

const home = resolveHarnessHome()            // <cwd>/.harness or $HARNESS_HOME
const { sessions } = harnessPaths(home)      // <home>/sessions
const file = sessionFile(home, 'session-1')  // <home>/sessions/session-1.jsonl
```

## Understand the implementation

`resolveHarnessHome(env, cwd)` 读 `HARNESS_HOME`，trim 后空值视为未设置。`harnessPaths(home)` 返回冻结的 `{ home, sessions }`。`sessionFile(home, id)` 在 `sessions` 下拼 `${id}.jsonl`。输入 home 是绝对路径时，所有结果也是绝对路径。

## Further Exploration

- [`@new-harness/session-persistence-jsonl`](../../session/persistence-jsonl/README.md)——使用这些路径的写入/读取实现。

## Model Experience

### What the model sees

不看到任何东西。

### Token effect

无。

### KV Cache effect

无。

## Known Limitations and Deferred Work

- **不创建目录。** `sessions/` 由调用方创建。
- **不清理 id。** 含路径分隔符的 session id 由调用方负责。
- **默认项目内。** 没有全局用户目录；需要共享位置时设置 `HARNESS_HOME`。

## Dev Note

这个包存在，是为了让 CLI、持久化和将来的工具共用一套目录约定，而不用互相 import。
