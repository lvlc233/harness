---
description: "home-paths 的路径约定与 home 身份：解析 HARNESS_HOME、sessions 目录、单个会话的 JSONL 文件，以及 home.json 身份文件。"
kind: "package-reference"
---

# @new-harness/home-paths

[English](README.md) | 中文

## Summary

`@new-harness/home-paths` 解析 harness home 及其下的路径，并持有 home 的身份文件。默认 home 是当前工作目录下的 `.harness`；`HARNESS_HOME` 可以覆盖，相对覆盖值按当前目录解析。路径函数只算路径，不创建目录、不碰文件。`ensureHomeIdentity(home)` 创建 home 目录并写一次 `<home>/home.json`；`readHomeIdentity(home)` 把它读回来。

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
import { ensureHomeIdentity, harnessPaths, readHomeIdentity, resolveHarnessHome, sessionFile } from '@new-harness/home-paths'

const home = resolveHarnessHome()            // <cwd>/.harness or $HARNESS_HOME
const { sessions } = harnessPaths(home)      // <home>/sessions
const file = sessionFile(home, 'session-1')  // <home>/sessions/session-1.jsonl
const identity = await ensureHomeIdentity(home)  // 文件缺失时创建 <home>/home.json
const same = await readHomeIdentity(home)    // 文件不存在时为 undefined
```

`home.json` 存 home 的身份：

```json
{"format":"harness.home/1","homeId":"<uuid>","createdAt":1700000000000}
```

文件结尾带换行，权限 `0o644`。`format` 必须是 `harness.home/1`；`homeId` 必须是非空字符串；`createdAt` 必须是有限数字。坏 JSON、未知 `format`、缺 `homeId` 或 `homeId` 为空、缺 `createdAt` 或它不是有限数字，两个函数都会抛错，错误信息里带文件路径。不修复、不补默认值。

## Understand the implementation

`resolveHarnessHome(env, cwd)` 读 `HARNESS_HOME`，trim 后空值视为未设置。`harnessPaths(home)` 返回冻结的 `{ home, sessions }`。`sessionFile(home, id)` 在 `sessions` 下拼 `${id}.jsonl`。输入 home 是绝对路径时，所有结果也是绝对路径。

`ensureHomeIdentity(home)` 先 `mkdir -p`，再用 `flag: 'wx'` 独占写身份，保证创建只有一个赢家。文件已存在（`EEXIST`）时读回并校验，返回已存的 `createdAt`，不重写；因此两个并发调用拿到同一个 `homeId`。返回的对象是冻结的。`readHomeIdentity(home)` 只在文件不存在时返回 `undefined`；文件存在但内容坏时抛错。

## Further Exploration

- [`@new-harness/session-persistence-jsonl`](../../session/persistence-jsonl/README.md)——使用这些路径的写入/读取实现。
- [`@new-harness/base`](../../bundle/base/README.md)——`createHarness()` 是 `home.json` 的唯一写入点。

## Model Experience

### What the model sees

不看到任何东西。

### Token effect

无。

### KV Cache effect

无。

## Known Limitations

- **`home.json` 缺失会被创建。** `ensureHomeIdentity()` 首次使用时写入；没走过 `createHarness()` 的 home 在此之前没有身份。
- **`home.json` 损坏会失败。** `createHarness()` 校验文件并带路径抛错；不修复、不改名、不换一个兜底身份。
- **路径函数不创建东西。** 只有 `ensureHomeIdentity()` 会建 home 目录；`sessions/` 仍由调用方创建。
- **不清理 id。** 含路径分隔符的 session id 由调用方负责。
- **默认项目内。** 没有全局用户目录；需要共享位置时设置 `HARNESS_HOME`。

## Dev Note

这个包存在，是为了让 CLI、持久化、supervisor 和将来的工具共用一套目录约定与同一个 home 身份，而不用互相 import。
