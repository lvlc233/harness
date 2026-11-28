---
description: "能力 profile 行：<home>/profiles/<name>/profile.json 解析成 createHarness 选项，显式入口 flag 优先，并可稳定 dump。"
kind: "package-reference"
---

# @new-harness/profile

[English](README.md) | 中文

## Summary

`@new-harness/profile` 是 profile 文件与 `createHarness` 之间的数据层。`BASE_ROWS` 把当前 `createHarness` 的缺省按能力各写一行；`<home>/profiles/<name>/profile.json` 里的用户 profile 按 id 覆盖行、用 `"disabled": true` 删除行、未知 id 得到 warning。`rowsToOptions()` 把最终行映射成 `HarnessOptions` 的能力子集，`dumpProfile()` 输出稳定 JSON 给 `--dump-profile`。

这个包不组装 harness，也不 import `@new-harness/base`；它只产出选项对象。它还拥有行挂载契约：`RowMount<T>` 是一行，`mount(ctx, input)` 把自己的能力装进去；`applyRows(ctx, rows, input)` 按顺序跑一串行，把返回的清理函数登记到 `ctx.effect`，同一 id 的后一行覆盖前一行。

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

一个 profile 是 harness home 下的目录。`default` 是隐式的：没有 `profiles/default/profile.json` 时直接沿用基线行。其它名字必须有文件。

```text
<home>/profiles/<name>/profile.json
```

```json
{
  "name": "coder",
  "bundles": ["base"],
  "rows": [
    { "id": "compaction", "config": { "mode": "summary", "maxHistoryChars": 12000 } },
    { "id": "memory", "disabled": true },
    { "id": "sandbox", "config": { "enabled": true, "kind": "windows-low", "deny": ["rm -rf"] } },
    { "id": "preset", "config": { "name": "coder" } }
  ]
}
```

行 id 与配置字段（config 整行替换，不做深合并）：

| 行 id | config | 映射到 |
|---|---|---|
| `system-prompt` | `{ "text": string }` | `systemPrompt`；基线行 config 为空，所以 `createHarness` 用自己的缺省 prompt |
| `route` | `{ "provider": string, "model": string }` | `route` |
| `compaction` | `{ "mode": "basic" \| "summary", "maxHistoryChars": 整数 }` | `compaction`、`maxHistoryChars` |
| `environment` | `{ "enabled": boolean }` | `environment` |
| `plugins` | `{ "enabled": boolean }` | `plugins` |
| `memory` | `{ "enabled": boolean }` | `memory` |
| `session-tools` | `{ "enabled": boolean }` | `sessionTools` |
| `sandbox` | `{ "enabled": boolean, "kind": "local" \| "windows-low", "deny": string[] }` | `sandbox`、`sandboxDeny` |
| `lsp` | `{ "enabled": boolean }` | `lsp` |
| `goal` | `{ "enabled": boolean }` | `goal` |
| `schedule` | `{ "enabled": boolean }` | `schedule` |
| `feedback` | `{ "enabled": boolean }` | `feedback` |
| `subagents` | `{ "enabled": boolean }` | `subagents` |
| `team` | `{ "enabled": boolean }` | `team` |
| `retries` | `{ "retries": 整数 }` | `retries` |
| `preset` | `{ "name": string }` | `preset`；没有基线行，加一行才能固定模式 |

CLI：

```sh
npm run chat -- --profile coder
npm run chat -- --profile coder --dump-profile
npm run chat -- --profile default --dump-profile
```

Web：

```sh
npm run web:serve -- --profile coder
npm run web:serve -- --profile coder --dump-profile
```

程序化调用：

```ts
import { dumpProfile, loadProfile, rowsToOptions } from '@new-harness/profile'

const profile = await loadProfile(home, 'coder')
const options = rowsToOptions(profile.rows) // 展开给 createHarness
console.log(dumpProfile(profile))
```

行挂载（`packages/bundle/{core,tools,host}` 用它）：

```ts
import { applyRows } from '@new-harness/profile'
import type { RowMount } from '@new-harness/profile'

const rows: readonly RowMount<{ cwd: string }>[] = [
  { id: 'fs', mount: (ctx, input) => mountFsProvider(ctx, input.cwd) },
  { id: 'tools', mount: (ctx, input) => mountFileTools(ctx, { cwd: input.cwd }) },
]
await applyRows(ctx, rows, { cwd: process.cwd() })
// ctx.fiber.dispose() 按逆序执行每个清理函数
```

## Understand the implementation

`loadProfile(home, name)` 读 `<home>/profiles/<name>/profile.json`。文件缺失只对 `default` 容忍，此时原样返回 `BASE_ROWS`；命名 profile 缺失时抛错并带完整文件路径。坏 JSON、顶层不是对象、顶层未知键、行形状不对、行 config 类型不对或带未知键都会抛错，错误信息一定带文件路径与行位置（`rows[2]`、`(id "sandbox")`）。`bundles` 接受缺省、`[]` 或 `["base"]`；其它值产生 warning 并被忽略，因为这一片只认识 base bundle。

`resolveRows(base, user)` 保持基线顺序：同 id 整行替换、`"disabled": true` 删除、未知 id 转成 warning 而不是错误，这样新 profile 不会让旧宿主启动失败。重复的用户 id 记 warning，最后一次声明生效。`rowsToOptions(rows)` 跳过 disabled 行、忽略未知 id，把每个已知行映射到同名字段；行 config 没写某个键就不贡献该字段，所以既能写 `{ "id": "memory", "config": { "enabled": false } }`，也能只写 `{ "id": "preset", "config": { "name": "coder" } }`。

`dumpProfile(profile)` 输出 `{ name, rows, warnings }`：行按 id 排序、对象键递归排序、warning 排序，同一份内容每次得到同一字符串。入口在 `--dump-profile` 时打印它并以 0 退出。

入口优先级（在 `apps/cli` 与 `apps/web` 里实现，不在这里）：显式 flag > `<home>/settings.json` > profile > `createHarness` 缺省。基线的 `route` 行刻意不传下去，因为传了会盖掉 preset 的 provider/model；所以显式 `--preset` 或会话 preset 会压过非缺省的 profile `route` 行。`ProfileService`（`ctx.profile`）暴露 resolved 行、映射后的 options 与 `dump()`，入口也可以直接用纯函数；它没有挂载副作用。

`applyRows(ctx, rows, input)` 是同一套行词汇表的挂载侧。它先按 id 去重，保留最后一次声明并放在第一次出现的位置（与 `resolveRows()` 对数据的“原位整行替换”同一规则），再按顺序 `await` 每个 `mount()`。`mount()` 可以返回清理函数，`applyRows` 把它登记成标签为 `row:<id>` 的 `ctx.effect`，于是 `ctx.fiber.dispose()` 按逆序拆行，行自己不用记着卸载。`mount()` 抛错时错误向上传播；已挂好的行保持挂载，随 context 一起清理。

## Further Exploration

- [`@new-harness/base`](../../bundle/base/README.md)——`createHarness`，`BASE_ROWS` 对照的缺省来源。
- [`@new-harness/preset`](../../preset/preset/README.md)——`preset` 行能指向的模式。
- [`@new-harness/settings`](../../settings/settings/README.md)——压在 profile 之上的宿主缺省。
- [`@new-harness/home-paths`](../../util/home-paths/README.md)——home（也就是 `profiles/`）在哪里。
- [`@new-harness/cli`](../../../apps/cli/README.md) 与 [`@new-harness/web`](../../../apps/web/README.md)——接 `--profile` 的两个入口。

## Model Experience

### What the model sees

只看到行的效果：被禁用的能力行会移除对应工具与上下文段；设置了 `system-prompt` 行时替换第一段 system 内容；`route` 决定 provider/model。profile JSON 本身从不进入请求。

### Token effect

禁用 `memory`、`session-tools`、`subagents`、`team`、`goal`、`schedule`、`feedback` 或 `lsp` 会从每个请求里移除工具 schema（以及部分 system 段），prompt 随之变小；改 `system-prompt` 直接改变它的长度。

### KV Cache effect

改 `system-prompt` 行或 `preset` 行会改变 system 前缀，下一轮缓存是冷的。

## Known Limitations and Deferred Work

- **只有一个 bundle。** `bundles` 只接受缺省、`[]` 或 `["base"]`，其它值 warning 并忽略。分层 bundle 与 patch 语义是下一片。
- **现在只做覆盖。** `applyRows()` 让同 id 的后一行替换前一行，但替换是全有全无的：没有按字段 patch，被覆盖行的清理函数根本不会登记。
- **整行替换。** 用户 config 替换基线 config，没有深合并；只写 `mode` 的 compaction 行会回落到 `createHarness` 的缺省预算。
- **preset 压过 route。** 显式 `--preset`/会话 preset 在场时 profile 的 `route` 行会被丢掉；取值等于缺省的 `route` 行也从不传下去。profile 表达不了“我的 route 加 preset 的工具”。
- **严格 config。** 类型不对与未知 config 键报错；未知行 id 只 warning。没有 schema 版本，也没有迁移。
- **没有锁。** 两个进程同时写同一个 profile 可能丢更新。
- **加载时机是进程启动。** 改 profile 影响下一个进程（或下一次 `--dump-profile`），不影响已运行的会话。
- **只接了入口。** CLI 与 Web 会读 profile；`@new-harness/sdk` 与 `@new-harness/headless` 仍然直接调 `createHarness`。

## Dev Note

行与 `createHarness` 的缺省逐一对应；这些缺省现在在 `packages/bundle/{core,tools,host}/src/index.ts` 的行里（缺省 system prompt 在 `bundle-host`），改的时候这个包的 `BASE_ROWS` 要跟着核对。缺省 system prompt 刻意不复制——一个所有者好过两份会悄悄漂移的文案。config 解析刻意严格：静默忽略拼错 `enabled` 的 profile 会让宿主看起来配好了，其实没有。
