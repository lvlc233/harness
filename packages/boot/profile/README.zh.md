---
description: "能力 profile：<home>/profiles/<name>/profile.json 选择 bundle、用 compose 给行打补丁、把能力行解析成 createHarness 选项，并可稳定 dump。"
kind: "package-reference"
---

# @new-harness/profile

[English](README.md) | 中文

## Summary

`@new-harness/profile` 是 profile 文件与 `createHarness` 之间的数据层，分两条线。能力线：`BASE_ROWS` 把当前 `createHarness` 的缺省按能力各写一行；`<home>/profiles/<name>/profile.json` 里的用户 profile 按 id 覆盖行、用 `"disabled": true` 删除行、未知 id 得到 warning；`rowsToOptions()` 把最终行映射成 `HarnessOptions` 的能力子集。装配线：`bundles` 选择要加载哪些 bundle 包（`loadBundles()`），`compose` 在挂载前用 `disabled` / 整行 `config` 替换 / `insert` 重排给这些行打补丁（`resolveComposeRows()`），最后 `applyRows()` 挂载。`dumpProfile()` 为两条线输出同一份稳定 JSON，给 `--dump-profile` 用。

这个包不组装 harness，也不 import `@new-harness/base`；它只产出选项对象与行清单。bundle 包按名字在运行期动态加载，所以它对 bundle 没有静态依赖。它还拥有行挂载契约：`RowMount<T>` 是一行，`mount(ctx, input, config)` 把自己的能力装进去；`applyRows(ctx, rows, input)` 按顺序跑一串行，把 `row.config` 作为第三个参数传进去，把返回的清理函数登记到 `ctx.effect`，同一 id 的后一行覆盖前一行。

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
  "bundles": ["@new-harness/bundle-core", "@new-harness/bundle-tools", "@new-harness/bundle-host"],
  "compose": [
    { "id": "web", "disabled": true },
    { "id": "todo", "insert": { "before": "tool-fs" } }
  ],
  "rows": [
    { "id": "compaction", "config": { "mode": "summary", "maxHistoryChars": 12000 } },
    { "id": "memory", "disabled": true },
    { "id": "sandbox", "config": { "enabled": true, "kind": "windows-low", "deny": ["rm -rf"] } },
    { "id": "preset", "config": { "name": "coder" } }
  ]
}
```

上面的 `rows` 配能力、映射成 `HarnessOptions`；`compose` 给 bundle 真正挂载的行打补丁。两者的 id 属于不同词汇表：`compose` 用 bundle 行 id（`fs-provider`、`tool-fs`、`web`、`subagents`、`delegate`、`session-title`……），`rows` 用下表的能力 id。bundle 行 id 在各 bundle 的 README 里（[core](../../bundle/core/README.md)、[tools](../../bundle/tools/README.md)、[host](../../bundle/host/README.md)）。

能力行 id 与配置字段（config 整行替换，不做深合并）：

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
import { applyRows, dumpProfile, loadBundles, loadProfile, resolveComposeRows, rowsToOptions } from '@new-harness/profile'

const profile = await loadProfile(home, 'coder')
const options = rowsToOptions(profile.rows) // 展开给 createHarness

// 装配线：加载 profile 的 bundle，打补丁，再挂载。
const bundles = await loadBundles(profile.bundles)
const composed = resolveComposeRows(bundles, profile.compose)
console.log(composed.warnings) // 未知行 id、缺失的 insert 锚点
await applyRows(ctx, composed.rows, input)

console.log(dumpProfile(profile))
```

`loadBundles()` 接受可选的 `importModule`，测试（或自定义加载器的调用方）用它替换动态 `import(name)`；`loadProfile()` 自己从不 import 任何包。

行挂载（`packages/bundle/{core,tools,host}` 用它）：

```ts
import { applyRows } from '@new-harness/profile'
import type { RowMount } from '@new-harness/profile'

const rows: readonly RowMount<{ cwd: string }>[] = [
  { id: 'fs', mount: (ctx, input) => mountFsProvider(ctx, input.cwd) },
  { id: 'tools', mount: (ctx, input) => mountFileTools(ctx, { cwd: input.cwd }) },
  { id: 'tuned', config: { limit: 10 }, mount: (ctx, input, config) => mountTunedTools(ctx, config) },
]
await applyRows(ctx, rows, { cwd: process.cwd() })
// ctx.fiber.dispose() 按逆序执行每个清理函数
```

## Understand the implementation

`loadProfile(home, name)` 读 `<home>/profiles/<name>/profile.json`。文件缺失只对 `default` 容忍，此时原样返回 `BASE_ROWS` 与默认 bundle 名；命名 profile 缺失时抛错并带完整文件路径。坏 JSON、顶层不是对象、顶层未知键、行形状不对、行 config 类型不对或带未知键都会抛错，错误信息一定带文件路径与行位置（`rows[2]`、`(id "sandbox")`）。`bundles` 必须是非空字符串数组；缺省与 `[]` 都等于默认的 `['@new-harness/bundle-core', '@new-harness/bundle-tools', '@new-harness/bundle-host']`，显式列表保序。`compose` 按同样方式校验：非空 `id`、布尔 `disabled`、对象 `config`，以及只带 `before` / `after` 之一的 `insert`。

`loadBundles(names, { importModule? })` 按顺序 import 每个名字并读它的 `profileBundle` 导出；直接导出两批行的包则回落到顶层 `rows` / `sessionRows`。每个 bundle 都会校验：行必须是带非空字符串 `id` 与函数 `mount` 的对象，缺导出直接抛错。所有失败都带 bundle 名（`cannot load bundle "@new-harness/bundle-x": ...`），因为包名写错是这里最常见的坏法。`importModule` 是给测试与自定义加载器的缝；生产代码不传，用 `import(name)`。

`resolveComposeRows(bundles, overrides)` 先按 bundle 顺序展开 `rows` 与 `sessionRows`。跨 bundle 重复的 id 沿用首次出现的位置、采用最后一次声明（与 `applyRows()`、`resolveRows()` 同一规则）。再按顺序应用每条覆盖：`disabled` 删除该行，`config` 整行替换（不深合并），`insert.before` / `insert.after` 按 id 找到锚点、把已有行挪过去——不复制行，也不新增行。未知行 id 与缺失的 insert 锚点只记 warning，不抛错；锚点缺失的行保持原位。覆盖会落在持有该 id 的那一批上，所以一份 profile 能同时改 `rows` 与 `sessionRows`。

`resolveRows(base, user)` 保持基线顺序：同 id 整行替换、`"disabled": true` 删除、未知 id 转成 warning 而不是错误，这样新 profile 不会让旧宿主启动失败。重复的用户 id 记 warning，最后一次声明生效。`rowsToOptions(rows)` 跳过 disabled 行、忽略未知 id，把每个已知行映射到同名字段；行 config 没写某个键就不贡献该字段，所以既能写 `{ "id": "memory", "config": { "enabled": false } }`，也能只写 `{ "id": "preset", "config": { "name": "coder" } }`。

`dumpProfile(profile)` 输出 `{ name, bundles, compose, rows, warnings }`：行按 id 排序、对象键递归排序、warning 排序；`bundles` 与 `compose` 保持声明顺序，因为它们是装配输入。入口在 `--dump-profile` 时打印它并以 0 退出。

入口优先级（在 `apps/cli` 与 `apps/web` 里实现，不在这里）：显式 flag > `<home>/settings.json` > profile > `createHarness` 缺省。基线的 `route` 行刻意不传下去，因为传了会盖掉 preset 的 provider/model；所以显式 `--preset` 或会话 preset 会压过非缺省的 profile `route` 行。`ProfileService`（`ctx.profile`）暴露 resolved 行、映射后的 options 与 `dump()`，入口也可以直接用纯函数；它没有挂载副作用。

`applyRows(ctx, rows, input)` 是同一套行词汇表的挂载侧。它先按 id 去重，保留最后一次声明并放在第一次出现的位置（与 `resolveRows()` 对数据的“原位整行替换”同一规则），再按顺序 `await` 每个 `mount()`，把 `row.config` 作为第三个参数传进去（没有 `config` 的行收到 `undefined`）。`mount()` 可以返回清理函数，`applyRows` 把它登记成标签为 `row:<id>` 的 `ctx.effect`，于是 `ctx.fiber.dispose()` 按逆序拆行，行自己不用记着卸载。`mount()` 抛错时错误向上传播；已挂好的行保持挂载，随 context 一起清理。

## Further Exploration

- [`@new-harness/base`](../../bundle/base/README.md)——`createHarness`，`BASE_ROWS` 对照的缺省来源。
- [`@new-harness/preset`](../../preset/preset/README.md)——`preset` 行能指向的模式。
- [`@new-harness/settings`](../../settings/settings/README.md)——压在 profile 之上的宿主缺省。
- [`@new-harness/home-paths`](../../util/home-paths/README.md)——home（也就是 `profiles/`）在哪里。
- [`@new-harness/cli`](../../../apps/cli/README.md) 与 [`@new-harness/web`](../../../apps/web/README.md)——接 `--profile` 的两个入口。

## Model Experience

### What the model sees

只看到行的效果：被禁用的能力行与被禁用的 bundle 行都会移除对应工具与上下文段；设置了 `system-prompt` 行时替换第一段 system 内容；`route` 决定 provider/model。profile JSON 本身从不进入请求。

### Token effect

禁用 `memory`、`session-tools`、`subagents`、`team`、`goal`、`schedule`、`feedback` 或 `lsp` 会从每个请求里移除工具 schema（以及部分 system 段），prompt 随之变小；`compose` 禁用 `web`、`skills`、`tool-git` 之类的 bundle 行同理。改 `system-prompt` 直接改变它的长度。

### KV Cache effect

改 `system-prompt` 行或 `preset` 行会改变 system 前缀，下一轮缓存是冷的。

## Known Limitations and Deferred Work

- **`compose` 不能新增行。** 它能删、能改配置、能重排 bundle 已经导出的行，但不能引入 bundle 没有的行；新行得由 bundle（或导出行的插件）提供。
- **行的 `config` 只接了线，还没人读。** `applyRows()` 会把 `row.config` 作为第三个参数传给 `mount()`，`compose` 也能整行替换它，但三个 bundle 目前都不读行配置——能力设置仍走 `rows` 线。缝留给 bundle 行以后接入。
- **重排可能破坏依赖。** 行是按依赖排序的（`fs-provider` 在 `tool-fs` 前、`subagents` 在 `delegate` 前）。`insert` 不做依赖检查：把 provider 挪到消费者后面会在挂载时失败。`disabled` 是唯一有文档化级联的情况——`delegate` 与 `team` 读 `subagents` 行的状态，删掉 `subagents` 也会带走这些工具。
- **整行替换。** 能力行与 `compose` 里的 `config` 都是整行替换，没有深合并；只写 `mode` 的 compaction 行会回落到 `createHarness` 的缺省预算。
- **没有别的 bundle 解析方式。** `loadBundles()` 用普通动态 `import` 解析名字，所以 bundle 必须是可解析的包名（workspace 里的 `@new-harness/bundle-*`）。没有搜索路径、没有相对路径写法、没有排序权重——数组顺序就是挂载顺序。
- **preset 压过 route。** 显式 `--preset`/会话 preset 在场时 profile 的 `route` 行会被丢掉；取值等于缺省的 `route` 行也从不传下去。profile 表达不了“我的 route 加 preset 的工具”。
- **严格 config。** 类型不对、未知 config 键、`bundles` 形状不对、`compose` 形状不对都报错；`compose` 里的未知 id 只 warning。没有 schema 版本，也没有迁移。
- **没有锁。** 两个进程同时写同一个 profile 可能丢更新。
- **加载时机是进程启动。** 改 profile 影响下一个进程（或下一次 `--dump-profile`），不影响已运行的会话。
- **只接了入口。** CLI 与 Web 会读 profile；`@new-harness/sdk` 与 `@new-harness/headless` 仍然直接调 `createHarness`（`headless` 会把传入的 `profile` 选项原样转发）。

## Dev Note

行与 `createHarness` 的缺省逐一对应；这些缺省现在在 `packages/bundle/{core,tools,host}/src/index.ts` 的行里（缺省 system prompt 在 `bundle-host`），改的时候这个包的 `BASE_ROWS` 要跟着核对。缺省 system prompt 刻意不复制——一个所有者好过两份会悄悄漂移的文案。config 解析刻意严格：静默忽略拼错 `enabled` 的 profile 会让宿主看起来配好了，其实没有。

bundle 加载是运行期动态 `import`，所以这个包对 bundle 没有静态依赖（bundle 反过来 import 这个包取类型）。测试注入 `importModule`，不依赖真实的失败路径：`tsx` 下真正坏的动态 import 报的是模块解析错误，其文本不稳定；注入的加载器才能稳定验证顺序、回落导出形状，以及带 bundle 名的错误信息。

`compose` 在所有 bundle 展开之后才跑，因此覆盖能跨 bundle——tools 的 `insert` 可以锚定 core 的行。重排刻意不做依赖检查；bundle 通过 `state` 自己强制的那一条依赖是 `subagents` → `delegate`/`team`，因为让这些工具在没有运行时的前提下挂着，只会在第一次调用时失败。
