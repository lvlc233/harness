---
description: "能力 profile：<home>/profiles/<name>/profile.json 选择 bundle、用 compose 给行打补丁、把能力行解析成 createHarness 选项，可用 entry 选入口，可 dump 清单 / 组合行 / JSON Schema，并可监听文件热重载。"
kind: "package-reference"
---

# @new-harness/profile

[English](README.md) | 中文

## Summary

`@new-harness/profile` 是 profile 文件与 `createHarness` 之间的数据层，分三条线。能力线：`BASE_ROWS` 把当前 `createHarness` 的缺省按能力各写一行；`<home>/profiles/<name>/profile.json` 里的用户 profile 按 id 覆盖行、用 `"disabled": true` 删除行、未知 id 得到 warning；`rowsToOptions()` 把最终行映射成 `HarnessOptions` 的能力子集。装配线：`bundles` 选择要加载哪些 bundle 包（`loadBundles()`），`compose` 在挂载前用 `disabled` / 整行 `config` 替换 / `insert` 重排给这些行打补丁（`resolveComposeRows()`），最后 `applyRows()` 挂载，并把每行的 `config` 作为 `mount()` 的第三个参数传下去——三个 bundle 会读它，所以 `compose` 的 config 真的能关掉一行的能力或改它的行为，config 没写的字段回落到 `input.options`。安装线：`installBundle()` / `removeBundle()` / `syncProfile()` / `listProfileBundles()` 在 `<home>/profiles/<name>/` 里跑 npm，按 `engines.newHarness` 检查每个包与宿主的兼容性，不兼容就回滚，把包名维护在清单的 `bundles` 里，并在 `sync` 时按清单重装依赖（`node_modules` 丢失后恢复），解析不到的 bundle 只记 warning。`dumpProfile()` 为两条数据线输出同一份稳定 JSON，给 `--dump-profile` 用；`dumpConfig()` 输出真正会挂载的行（打过 `compose`、按挂载顺序），给 `--dump-config` 用；`dumpConfigSchema()` 输出 `profile.json` 的 draft 2020-12 JSON Schema，给 `--dump-config-schema` 用，每个能力行 / 已加载 bundle 行一个钉住 `id` 的分支，`rows[].config` 与 `compose[].config` 都用该行自己的 `configSchema`。`watchProfile()` 把 `profile.json` 的修改报成内容 sha1 revision，Web 宿主靠它做运行中热重载，CLI 用来在两次输入之间重建 harness。

清单里可选的 `entry` 决定 `dsh <profile>` 启动什么：`chat`（缺省，终端 REPL）、`web`（HTTP 宿主）、`headless`（一条 prompt、一次回答、退出）、`sdk`（程序化客户端的 REPL）、`acp`（保留值，本构建报不可用）。这个包只负责保存与校验它（`profile.entry`，按 `PROFILE_ENTRIES` 检查）；真正分派在 CLI 启动器里。

这个包不组装 harness，也不 import `@new-harness/base`；它只产出选项对象与行清单。bundle 包按名字在运行期动态加载，所以它对 bundle 没有静态依赖。它还拥有行挂载契约：`RowMount<T>` 是一行，`mount(ctx, input, config)` 把自己的能力装进去；`applyRows(ctx, rows, input)` 按顺序跑一串行，把 `row.config` 作为第三个参数传进去，把返回的清理函数登记到 `ctx.effect`，同一 id 的后一行覆盖前一行。行还可以声明 `configSchema`——它自己 `config` 的 JSON Schema——`dumpConfigSchema()` 会把它用作该行 id 在 `compose[].config` 上的分支。

它还拥有 base home → 数据根的映射：`profileDataHome(baseHome, name)` 对 `default` 返回 `baseHome`，对其它 profile 返回 `<baseHome>/profiles/<name>`，所以命名 profile 的会话、设置、presets 与插件数据都和它自己的 `profile.json` 放在一起。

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

`profileDataHome(baseHome, name)` 给出一个 profile 的运行时数据根。`default` 返回 `baseHome` 本身，所以 `<home>/sessions`、`<home>/settings.json`、`<home>/presets/` 都保持原路径。其它名字返回 `<baseHome>/profiles/<name>`——profile 目录就是它自己的数据根，会话、设置、presets 与插件数据都和 `profile.json` 放在一起。入口（CLI/Web）使用这套映射；`loadProfile()` 自己只读清单，并把这个目录作为 `profile.dir` 报出来，不创建它。

```json
{
  "name": "coder",
  "entry": "chat",
  "bundles": ["@new-harness/bundle-core", "@new-harness/bundle-tools", "@new-harness/bundle-host"],
  "compose": [
    { "id": "web", "disabled": true },
    { "id": "todo", "insert": { "before": "tool-fs" } }
  ],
  "rows": [
    { "id": "compaction", "config": { "strategy": "summary", "maxHistoryChars": 12000 } },
    { "id": "memory", "disabled": true },
    { "id": "sandbox", "config": { "enabled": true, "kind": "windows-low", "deny": ["rm -rf"] } },
    { "id": "preset", "config": { "name": "coder" } }
  ]
}
```

上面的 `rows` 配能力、映射成 `HarnessOptions`；`compose` 给 bundle 真正挂载的行打补丁。两者的 id 属于不同词汇表：`compose` 用 bundle 行 id（`fs-provider`、`tool-fs`、`web`、`subagents`、`delegate`、`session-title`……），`rows` 用下表的能力 id。bundle 行 id 在各 bundle 的 README 里（[core](../../bundle/core/README.md)、[tools](../../bundle/tools/README.md)、[host](../../bundle/host/README.md)）。

`compose` 条目的 `config` 是真的会被读的：三个 bundle 把它当作 `mount()` 的第三个参数，并让它压过 `HarnessOptions`，所以 `{ "id": "sandbox", "config": { "enabled": false } }` 不挂 sandbox provider，`{ "id": "compaction", "config": { "strategy": "summary" } }` 换成摘要压缩器，`{ "id": "memory", "config": { "enabled": false } }` 去掉 memory 工具。config 没写的字段回落到 `input.options`；不写 `config` 的行行为与“行配置还没被消费”时完全一致——profile 不需要把要覆盖的选项再抄一遍。哪些行读 config、有哪些字段，写在各 bundle 的 README 里；选项本身是函数或凭证的行（`ask`、`search`、`approve`、`guard`、`llmFactory`、API key）以及 core 的 session/route 行刻意只走选项，因为 JSON config 带不了它们。

`entry`（上面的 `"chat"`）决定入口：`dsh coder` 不再总是开 chat REPL，而是按它启动。`chat`（缺省）开终端 REPL；`web` 起 HTTP 宿主；`headless` 把剩余位置参数当 prompt 跑一轮后退出；`sdk` 开程序化客户端的 REPL；`acp` 预留给将来的 ACP 入口，本构建报 `profile entry "acp" is not available in this build`。未知值在加载时报错并列出五个合法值。入口自己的选项（`web` 的 `--port`、`--token`、`--yes`、`--model`、`--preset`、`--title`；`headless` 的 `--yes`）留在命令行上由启动器透传，不写进 profile。

能力行 id 与配置字段（config 整行替换，不做深合并）：

| 行 id | config | 映射到 |
|---|---|---|
| `system-prompt` | `{ "text": string }` | `systemPrompt`；基线行 config 为空，所以 `createHarness` 用自己的缺省 prompt |
| `route` | `{ "provider": string, "model": string, "reasoningEffort"?: string, "maxTokens"?: 正整数, "temperature"?: [0,2] 内数字, "stop"?: 非空字符串数组 }` | `route`，可选生成字段进 `generation` |
| `compaction` | `{ "strategy": "basic" \| "summary", "maxHistoryChars": 整数 }` | `compaction`、`maxHistoryChars` |
| `environment` | `{ "enabled": boolean }` | `environment` |
| `plugins` | `{ "enabled": boolean }` | `plugins` |
| `memory` | `{ "enabled": boolean }` | `memory` |
| `session-tools` | `{ "enabled": boolean }` | `sessionTools` |
| `sandbox` | `{ "enabled": boolean, "kind": "local" \| "windows-low" \| "os", "access": "read-only" \| "workspace-write" \| "danger-full-access", "deny": string[] }` | `sandbox`、`sandboxDeny` |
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
npm run chat -- coder                 # 同上，但入口由 profile 的 entry 决定
npm run chat -- coder --resume
npm run chat -- --profile coder --dump-profile
npm run chat -- --profile coder --dump-config
npm run chat -- --profile coder --dump-config-schema
npm run chat -- --profile default --dump-profile
npm run chat -- sessions --profile coder
```

`new-harness <profile>`（本仓库里是 `npm run chat -- <profile>`）先读 profile，再按它的 `entry` 启动；已知子命令优先，所以名字与子命令相同的 profile 只能用 `--profile <name>` 选择。profile 形式也接受 `--dump-profile`，只看不启动。

`--dump-profile` 只读清单：`{ name, entry, dir, bundles, compose, rows, warnings }`，行按 id 排序。`--dump-config` 还会加载 bundle，输出 `{ name, dir, bundles, rows, sessionRows, profileWarnings, composeWarnings }`：`rows` 是打过 `compose` 的行、按挂载顺序排列（disabled 已剔除、`insert` 已生效，每项 `{ id, config? }`），`sessionRows` 只有 id；当某条 `compose` 看起来没起作用时，这是用来核对的实际快照——它显示的 `config` 就是该行真正会读的那份。`--dump-config-schema` 输出 `profile.json` 的 draft 2020-12 schema：`entry` 枚举 `PROFILE_ENTRIES`；`rows[]` 每个能力 id 一个 `oneOf` 分支，`id` 用 `const` 钉住、`config` 是该能力的字段级 schema，另加一个“未知 id + 任意对象 config”的回落分支；`compose[]` 每个加载后 bundle 导出的行 id（取 `compose` 打补丁**之前**，所以你禁用的行仍然是合法目标）一个分支，`config` 用它自己的 `configSchema`（没声明时是 `{ "type": "object" }`），`insert` 锚点也枚举同一组 id。后两者在 bundle 加载失败时以 1 退出，warning 写 stderr。

`--home` 是 base home；带 `--profile coder` 时 CLI 读写该 profile 的会话、设置、presets、commands 与插件数据，都在 `<home>/profiles/coder` 下；`default` 仍用 `<home>`。

往 profile 目录里装 bundle 包（npm 是缺省也是支持路径；只有显式选择 `--pm` 时才会跑别的包管理器）：

```sh
new-harness profile install ./bundle-hello --profile coder
new-harness profile install @scope/bundle-x@^1.2.0 --profile coder
new-harness profile sync --profile coder
new-harness profile list --profile coder
new-harness profile remove @scope/bundle-x --profile coder
```

`profile install` 在 `<home>/profiles/<name>/package.json` 缺失时写最小清单（`{ "name": "new-harness-profile-<name>", "private": true, "type": "module" }`；已有文件原样不动），在该目录跑 `<pm> install --no-audit --no-fund --ignore-scripts <spec>`，检查装上的包的 `engines.newHarness`，把包名追加进 `profile.json` 的 `bundles`（保留其它字段，按排序后的键稳定写回），并打印包名、版本与声明的 range。`bundles` 缺省或 `[]` 表示默认的 core → tools → host 列表，所以安装是往这个列表追加，而不是替换它。`profile sync` 在同一目录按 `package.json` 重装声明的依赖（不带 spec），再逐个校验 `bundles` 里的名字能否从 profile 目录解析到——恢复成功的打印出来，解析不到的以 `profile:` warning 写 stderr、不让命令失败；丢 `node_modules` 或换机器之后用它。`profile remove` 卸载包、从 `bundles` 里删掉名字、删掉卸载后变空的 `node_modules/@scope` 目录，并清掉该包在 `package-lock.json` 里的残留条目（本地 `file:` 依赖会留一条指向源目录的 `extraneous` 记录）；名字本来就不在清单里时只卸载、仍然以 0 退出。`list` 每行打印一个 bundle 名。

bundle 用可选的旧式 range 声明宿主兼容性：

```json
{ "engines": { "newHarness": ">=0.1.0" } }
```

不写 `engines.newHarness` 视为兼容——三个 workspace bundle（`bundle-core`、`bundle-tools`、`bundle-host`）没有这个字段。range 非法或宿主版本不在 range 内时，安装失败**并且**回滚依赖（`npm uninstall`；原本就是依赖的包再装回旧 spec），所以被拒的 bundle 既不留 dependency，也不留 `bundles` 条目。

Web：

```sh
npm run web:serve -- --profile coder
npm run web:serve -- --profile coder --dump-profile
```

程序化调用：

```ts
import { applyRows, dumpConfig, dumpConfigSchema, dumpProfile, installBundle, listProfileBundles, loadBundles, loadProfile, profileDataHome, removeBundle, resolveComposeRows, rowsToOptions, syncProfile, watchProfile } from '@new-harness/profile'

const profile = await loadProfile(home, 'coder')
const options = rowsToOptions(profile.rows) // 展开给 createHarness

// 运行时数据根：default 是 base home，其它 profile 是自己的目录。
// 用它当 createHarness 的 home，会话/设置/插件才按 profile 落盘。
const dataHome = profileDataHome(home, 'coder') // <home>/profiles/coder
console.assert(dataHome === profile.dir)

// 装配线：加载 profile 的 bundle，打补丁，再挂载。
// baseDir 让包名从 profile 目录解析——`profile install` 就装在那里
// （<home>/profiles/coder/node_modules）。
const bundles = await loadBundles(profile.bundles, { baseDir: profile.dir ?? join(home, 'profiles', 'coder') })
const composed = resolveComposeRows(bundles, profile.compose)
console.log(composed.warnings) // 未知行 id、缺失的 insert 锚点
await applyRows(ctx, composed.rows, input)

console.log(dumpProfile(profile))

// 真正会挂载的行（按挂载顺序），以及 profile 编辑器需要的 schema。
// schema 直接收行对象：每行自己的 configSchema 成为该行 id 在
// `rows[].config` / `compose[].config` 上的分支。
console.log(dumpConfig(profile, composed))
console.log(dumpConfigSchema([...bundles.flatMap((bundle) => [...bundle.rows, ...(bundle.sessionRows ?? [])])]))

// 监听 <home>/profiles/coder/profile.json；只有内容 sha1 变化才回调
// （同内容再保存一次不算）。
const stop = watchProfile(profile.dir ?? join(home, 'profiles', 'coder'), (event) => {
  console.log(event.revision) // 40 位十六进制；编辑时才变，单纯保存不变
})
stop() // 幂等

// 安装线。
const installed = await installBundle({ home, profile: 'coder', spec: './bundle-hello' }) // { name, version?, engines? }
const names = await listProfileBundles(home, 'coder')
// node_modules 丢了或 profile 换机器后，按 package.json 恢复：
// installed 是解析到的 bundle，warnings 是其余解析不到的。
const synced = await syncProfile(home, 'coder') // { installed: string[], warnings: string[] }
const removed = await removeBundle({ home, profile: 'coder', name: installed.name })
```

`loadBundles()` 接受可选的 `importModule`，测试（或自定义加载器的调用方）用它替换动态 `import(name)`；`loadProfile()` 自己从不 import 任何包。`installBundle()` / `removeBundle()` 缺省 `packageManager: 'npm'`，并接受 `hostVersion`，调用方（或测试）可以固定宿主版本，而不是去读仓库版本。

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

`loadProfile(home, name)` 读 `<home>/profiles/<name>/profile.json`。文件缺失只对 `default` 容忍，此时原样返回 `BASE_ROWS` 与默认 bundle 名；命名 profile 缺失时抛错并带完整文件路径。坏 JSON、顶层不是对象、顶层未知键、行形状不对、行 config 类型不对或带未知键都会抛错，错误信息一定带文件路径与行位置（`rows[2]`、`(id "sandbox")`）。`entry` 可选、缺省 `chat`；不在 `PROFILE_ENTRIES`（`chat`、`web`、`headless`、`sdk`、`acp`）里的值直接抛错并列出全部合法值，否则拼错的入口会悄悄启动 chat。`bundles` 必须是非空字符串数组；缺省与 `[]` 都等于默认的 `['@new-harness/bundle-core', '@new-harness/bundle-tools', '@new-harness/bundle-host']`，显式列表保序。`compose` 按同样方式校验：非空 `id`、布尔 `disabled`、对象 `config`，以及只带 `before` / `after` 之一的 `insert`。返回值始终带已解析的 `entry`、`dir`（`<home>/profiles/<name>`，目录存不存在都给出）与最终行；清单里的 `name` 覆盖只改 `name`，不改 `dir`，因为 `dir` 才是文件系统实际使用的位置。

`loadBundles(names, { importModule?, baseDir?, hostVersion? })` 按顺序 import 每个名字并读它的 `profileBundle` 导出；直接导出两批行的包则回落到顶层 `rows` / `sessionRows`。给了 `baseDir` 时先用 `createRequire(<baseDir>/package.json)` 解析包名——装进 `<home>/profiles/<name>/node_modules` 的 bundle 靠这条路径被找到——失败再退回普通 `import(name)`。`@new-harness/base` 的 `composeHarness()` 就是把 `profile.dir` 当作这个 `baseDir` 传进去的，所以非默认 profile 即使 `home` 已经是它自己的数据根，也能找到装进 profile 目录的 bundle。每个 bundle 都会校验：行必须是带非空字符串 `id` 与函数 `mount` 的对象，缺导出直接抛错。真实 import 之后会定位该包自己的 `package.json` 检查 `engines.newHarness`：不兼容就抛错，错误里带包名、版本与 range（`cannot load bundle "@scope/x"@1.0.0: requires engines.newHarness ">=9.0.0" but the host is 0.1.0`）。定位不到包清单时跳过检查——“找不到”不等于“不兼容”。所有失败都带 bundle 名（`cannot load bundle "@new-harness/bundle-x": ...`），因为包名写错是这里最常见的坏法。`importModule` 是给测试与自定义加载器的缝；注入模块时既不做包解析也不做 engines 检查。

`syncProfile(home, name, { packageManager? })` 是恢复路径：先确保 profile 目录与它的 `package.json` 存在，在该目录跑不带 spec 的 `<pm> install --no-audit --no-fund --ignore-scripts`（重装 `package.json` 里声明的东西），再按 `loadBundles({ baseDir })` 的方式逐个从 profile 目录解析 `bundles`，返回 `{ installed, warnings }`。仍解析不到的 bundle 只记 warning、不抛错：默认的 core/tools/host 由宿主自己的 `node_modules` 提供、靠 Node 向上查找解析，所以“不在 profile 里”不等于 harness 坏了。它不会安装只出现在 `bundles` 里、却没写进 `package.json` 的包——那是 `profile install` 的事。

`installBundle({ home, profile, spec, packageManager?, hostVersion? })` 跑完整条目录流程：`ensureProfilePackage()` 写最小 `package.json`（已有文件原样不动，不管它写了什么）；先解析 spec 对应的包名（本地路径读它的 `package.json`，所以坏 spec 在动手之前就失败）；在 profile 目录（`cwd`）里跑 `<pm> install --no-audit --no-fund --ignore-scripts <spec>`；用 `dependencies` 里新增/变化的键得到装上的包名；逐个读包清单并调用 `checkBundleEngines(pkgJson, hostVersion)`；全部通过才更新 `bundles`。不兼容时先 `uninstall` 本次新增或变化的每个包（变化过的再装回旧 spec），再抛错。`checkBundleEngines()` 把缺 `engines` 字段、缺 `engines.newHarness` 键、`engines` 不是对象都视为兼容；声明了就必须是合法 semver range，否则返回 `reason` 而不是抛错。

包管理器在调用时选择：`'npm'` 是缺省，按 `node <npm-cli.js> …` 执行（Windows 上直接 spawn `npm.cmd` 会报 `EINVAL`，走 shell 又会把用户 spec 拼进命令行）。`'pnpm'` 按命令名加 shell 透传；本机的 pnpm 是 corepack shim，调用它可能自己联网下载、并把 `packageManager` 写进 profile 的 `package.json`，所以它从不是缺省，测试也从不跑它。`resolveHostVersion()` 从本包向上找 `new-harness` 仓库根的 `package.json`，在仓库外使用时回退 `NEW_HARNESS_VERSION` / `0.0.0`。

`resolveComposeRows(bundles, overrides)` 先按 bundle 顺序展开 `rows` 与 `sessionRows`。跨 bundle 重复的 id 沿用首次出现的位置、采用最后一次声明（与 `applyRows()`、`resolveRows()` 同一规则）。再按顺序应用每条覆盖：`disabled` 删除该行，`config` 整行替换（不深合并），`insert.before` / `insert.after` 按 id 找到锚点、把已有行挪过去——不复制行，也不新增行。未知行 id 与缺失的 insert 锚点只记 warning，不抛错；锚点缺失的行保持原位。覆盖会落在持有该 id 的那一批上，所以一份 profile 能同时改 `rows` 与 `sessionRows`。

`resolveRows(base, user)` 保持基线顺序：同 id 整行替换、`"disabled": true` 删除、未知 id 转成 warning 而不是错误，这样新 profile 不会让旧宿主启动失败。重复的用户 id 记 warning，最后一次声明生效。`rowsToOptions(rows)` 跳过 disabled 行、忽略未知 id，把每个已知行映射到同名字段；行 config 没写某个键就不贡献该字段，所以既能写 `{ "id": "memory", "config": { "enabled": false } }`，也能只写 `{ "id": "preset", "config": { "name": "coder" } }`。

`dumpProfile(profile)` 输出 `{ name, entry, bundles, compose, rows, warnings }`：行按 id 排序、对象键递归排序、warning 排序；`bundles` 与 `compose` 保持声明顺序，因为它们是装配输入。`entry` 始终在，包括缺省的 `chat`。入口在 `--dump-profile` 时打印它并以 0 退出。

`dumpConfig(profile, composed)` 输出 `{ name, dir, bundles, rows, sessionRows, profileWarnings, composeWarnings }`。它与 `dumpProfile()` 的区别是记录装配结果而不是清单：`rows` 是把 `resolveComposeRows().rows` 投影成 `{ id, config? }`、按挂载顺序排列——disabled 行已经不在、`insert` 已经挪过——所以行刻意**不**排序，顺序本身就是内容。`sessionRows` 只有 id（那批行要等会话打开才挂）。对象键递归排序、两组 warning 排序，所以同一份 profile 加同一组 bundle 每次得到同一文本。`config` 是 bundle/挂载侧看到的整行配置，因此 `--dump-config` 就是核对 `compose` 到底改出了什么的工具。

`dumpConfigSchema(rows)` 输出 `profile.json` 的 JSON Schema（draft 2020-12）：顶层 `name` / `entry` / `bundles` / `rows` / `compose`，处处 `additionalProperties: false`；`entry` 枚举 `PROFILE_ENTRIES`。两个数组都是 `oneOf` 的 `id` 钉住分支：`rows[]` 每个 `KNOWN_ROW_IDS` 能力一个分支，`config` 用本包的 `CAPABILITY_CONFIG_SCHEMAS[id]`；`compose[]` 每个已加载行 id 一个分支，`config` 用该行自己的 `configSchema`（没声明时 `{ "type": "object" }`），`insert.before|after` 枚举传入的 id。两个数组还各有一个回落分支：`id` 是非空字符串且 `not: { enum: [...已知 id] }`，`config` 是任意对象——加载器对未知 id 只 warning，schema 不能比它更严。行由调用方给，因为这个包自己不加载 bundle；给的是 `compose` 打补丁**之前**的已加载行，因为用打补丁之后的行会把清单刚禁用的行排除掉，让一份合法清单在自己的 schema 下变成非法。`insert` 带 `oneOf: [{ required: ["before"] }, { required: ["after"] }]`，与加载器“恰好一个锚点”的规则一致。能力行的 config schema 留在本包（与 `rowOptions()` 的校验一一对应），bundle 行的 config schema 由 bundle 自己声明，schema 因此跟着 profile 实际加载的 bundle 走。

`watchProfile(profileDir, onChange, { debounceMs?, pollMs? })` 监听 `<profileDir>/profile.json`，内容变化时调用 `onChange({ revision })`。三种状态都要工作：文件已存在、文件还不存在（等它被创建）、目录都还不存在（轮询等目录出现）。它同时挂着 `fs.watch(目录)` 取即时事件与 `fs.watchFile(文件)` 轮询兜底——Windows 上编辑器用重命名替换文件、网络盘等情况下前者可能不触发，而文件句柄被删掉重建时只有轮询能活下来。事件先按 `debounceMs`（缺省 200ms）合并，`revision` 是文件字节的 sha1，所以“保存了但内容没动”不会回调。基线在函数返回前同步读一次，调用方拿到 `stop` 之后写入的任何内容都算变化，初始异步读取不会把第一次修改吞掉。读取失败（文件被删、临时被锁）也照样回调，`revision` 换成错误码 + mtime 的摘要，由调用方决定含义。`stop()` 拆掉 watcher、轮询与待触发定时器，可重复调用；`fs.watch` 句柄与轮询定时器都 unref，不会单独把进程拖住。

入口优先级（在 `apps/cli` 与 `apps/web` 里实现，不在这里）只在根 README 的“配置优先级”一节维护。基线的 `route` 行刻意不传下去，因为传了会盖掉 preset 的 provider/model；所以显式 `--preset` 或会话 preset 会压过非缺省的 profile `route` 行。同一个 `route` 行上可选的生成参数（`reasoningEffort`、`maxTokens`、`temperature`、`stop`）映射到 `ProfileOptions.generation`，入口再作为 `HarnessOptions.generation` 传下去；显式 CLI flag 逐字段压过它（`stop` 没有 flag，只可能来自 profile），provider/`llm.json` 默认与模型元数据排在它下面、由 `prepareCall()` 合并（`stop` 没有这两层默认）。`ProfileService`（`ctx.profile`）暴露 resolved 行、映射后的 options 与 `dump()`，入口也可以直接用纯函数；它没有挂载副作用。

`removeBundle({ home, profile, name, packageManager? })` 卸载包（只在 `package.json` 存在时动手，不会为了卸载去建 profile 目录）、从 `bundles` 里删掉列过的名字，然后清掉 `npm uninstall` 不会清的两处残留：空的 `node_modules/@scope` 目录，以及该包在 `package-lock.json` 里的记录（根 `dependencies` 键、`node_modules/<name>` 包键，以及本地 `file:` 依赖那条键为源路径的 `extraneous` 记录）。只有真的匹配到东西才重写 lock；坏掉或读不了的 lock 原样不动。

`applyRows(ctx, rows, input)` 是同一套行词汇表的挂载侧。它先按 id 去重，保留最后一次声明并放在第一次出现的位置（与 `resolveRows()` 对数据的“原位整行替换”同一规则），再按顺序 `await` 每个 `mount()`，把 `row.config` 作为第三个参数传进去（没有 `config` 的行收到 `undefined`）。行的 `configSchema` 只服务于 schema 输出，不参与挂载：加载器不按它校验 `compose[].config`，行自己用类型检查读字段、缺失或类型不对就回落到 `input.options`。`mount()` 可以返回清理函数，`applyRows` 把它登记成标签为 `row:<id>` 的 `ctx.effect`，于是 `ctx.fiber.dispose()` 按逆序拆行，行自己不用记着卸载。`mount()` 抛错时错误向上传播；已挂好的行保持挂载，随 context 一起清理。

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
- **不是每个行都读 config。** 能力开关行会读（`sandbox`、`compaction`、各布尔行、`plugins`、`environment`、`system-prompt`……），但选项本身是函数、凭证或入口级取值的行（`ask`、`search`、`approve`、`guard`、API key、`session`、`route`、`preset`）只走选项——JSON profile 表达不了它们。给这些行写 `compose` config 会被接受并忽略。
- **行 config 的 schema 只是编辑器的。** `configSchema` 驱动 `--dump-config-schema`（补全/校验）；加载器不按它校验 `compose[].config`，行读字段时做类型检查、缺失或类型不对就回落 `input.options`。所以 compose config 里的拼写错误在挂载时表现为静默回落，而不是加载错误。
- **重排可能破坏依赖。** 行是按依赖排序的（`fs-provider` 在 `tool-fs` 前、`subagents` 在 `delegate` 前）。`insert` 不做依赖检查：把 provider 挪到消费者后面会在挂载时失败。`disabled` 是唯一有文档化级联的情况——`delegate` 与 `team` 读 `subagents` 行的状态，删掉 `subagents` 也会带走这些工具。
- **整行替换。** 能力行与 `compose` 里的 `config` 都是整行替换，没有深合并；只写 `strategy` 的 compaction 行会回落到 `createHarness` 的缺省预算。
- **缺省加载没有搜索路径。** 不给 `baseDir` 时 `loadBundles()` 用普通动态 `import` 解析名字，所以 bundle 必须是可解析的包名（workspace 里的 `@new-harness/bundle-*`）。装进 profile 目录的 bundle 由 `composeHarness()` 传 `profile.dir` 作 `baseDir` 来解析。没有排序权重——数组顺序就是挂载顺序。
- **安装流是 npm 形状的。** `profile install` 在 profile 目录里跑一次 `npm install`；它不建依赖图、不与 workspace 去重、也不验证 bundle 的导出（那是下一次 `loadBundles()` 的事）。`profile sync` 同样只重放 profile 的 `package.json`：只在 `bundles` 里出现、从没写成依赖的 bundle 会被报成解析不到而不是被装上，sync 也不重跑 `engines.newHarness` 检查。`--pm pnpm` 透传但没被测试覆盖，corepack shim 可能尝试下载 pnpm。
- **engines 是声明，不是硬契约。** 不写 `engines.newHarness` 按设计视为兼容（缺省 workspace bundle 都没声明），所以这个检查只能挡住“声明了不支持”的 bundle，不能把 bundle 钉在某个宿主 API 版本上。
- **preset 压过 route。** 显式 `--preset`/会话 preset 在场时 profile 的 `route` 行会被丢掉；取值等于缺省的 `route` 行也从不传下去。profile 表达不了“我的 route 加 preset 的工具”。
- **严格 config。** 类型不对、未知 config 键、`bundles` 形状不对、`compose` 形状不对都报错；`compose` 里的未知 id 只 warning。没有 schema 版本，也没有迁移。
- **没有锁。** 两个进程同时写同一个 profile 可能丢更新。
- **加载时机是进程启动，Web 除外。** CLI 与新进程只读一次 profile；Web 宿主用 `watchProfile()` 监听 `<baseHome>/profiles/<name>/profile.json`，变化时重读 profile 并以同一 session id 重建活跃 harness（重读或重建失败时保留旧 harness、写 stderr，并把失败记进 `/api/profile` 的 `warnings`）。CLI 也监听启动时已存在的 profile 清单，并在两次输入之间按新行重建 harness（沿用同一 session id），重建失败保留旧 harness。已运行的 SDK 会话不会重载。
- **热重载是重建，不是打补丁。** profile 变化会拆掉活跃 harness 再建一个新的，所以只活在旧 context 里的会话内状态——`todo_write` 列表、已挂载的 MCP/LSP 客户端、插件运行态——会重来；JSONL 会话记录会重新打开，对话历史还在。Web `SessionHost` 里其它已打开的会话也随旧宿主释放，下次切回去时从磁盘重建。
- **`watchProfile()` 报的是内容，不是意图。** 它比较内容 sha1，说不出改了哪个字段；写到一半失败时可能先产生一个中间 revision 再到最终 revision，`debounceMs` 只能减少、不能消除这种情况。拿到 revision 后应该去 `loadProfile()` 读内容，而不要假设“一次逻辑编辑一个回调”。
- **`entry` 只选入口，不选选项。** profile 可以写 `web`，但 `--port`、`--token`、`--yes` 与模型 flag 仍在命令行上；profile 固定不了它们。名字与子命令相同的 profile（`chat`、`run` 等）必须用 `--profile <name>` 选择，因为已知子命令优先。
- **`acp` 只是声明，没有实现。** schema 接受这个值，方便提前写好将来 ACP 入口的 profile；本构建的启动器会报 `profile entry "acp" is not available in this build`，而不是回落到 chat。
- **只接了入口。** CLI 与 Web 会读 profile；`@new-harness/sdk` 与 `@new-harness/headless` 仍然直接调 `createHarness`（`headless` 会把传入的 `profile` 选项原样转发）。

## Dev Note

行与 `createHarness` 的缺省逐一对应；这些缺省现在在 `packages/bundle/{core,tools,host}/src/index.ts` 的行里（缺省 system prompt 在 `bundle-host`），改的时候这个包的 `BASE_ROWS` 要跟着核对。缺省 system prompt 刻意不复制——一个所有者好过两份会悄悄漂移的文案。config 解析刻意严格：静默忽略拼错 `enabled` 的 profile 会让宿主看起来配好了，其实没有。

bundle 加载是运行期动态 `import`，所以这个包对 bundle 没有静态依赖（bundle 反过来 import 这个包取类型）。测试注入 `importModule`，不依赖真实的失败路径：`tsx` 下真正坏的动态 import 报的是模块解析错误，其文本不稳定；注入的加载器才能稳定验证顺序、回落导出形状，以及带 bundle 名的错误信息。

`compose` 在所有 bundle 展开之后才跑，因此覆盖能跨 bundle——tools 的 `insert` 可以锚定 core 的行。重排刻意不做依赖检查；bundle 通过 `state` 自己强制的那一条依赖是 `subagents` → `delegate`/`team`，因为让这些工具在没有运行时的前提下挂着，只会在第一次调用时失败。

安装线的测试建临时 home 与临时的本地 fixture bundle，然后真的用绝对路径对 fixture 跑 npm（`--no-audit --no-fund --ignore-scripts`，离线，每次约 1.5 秒）。`tests/sync.spec.ts` 用同样的方式跑恢复路径——安装、删 `node_modules`、`syncProfile()` 再加载——外加一个只该 warning 的缺失 bundle，和一次必须既不留 lock 条目、也不留空 `@scope` 目录的 remove。测试注入固定的 `hostVersion`，不依赖仓库版本；另一种做法——把包管理器 mock 掉——证明不了 `dependencies` 与 `node_modules` 真的落在 `loadBundles({ baseDir })` 会看的位置。`removeBundle()` 报的是“清单里原本有没有这个名字”，不是 npm 找没找到可卸载的东西，因为 `npm uninstall` 一个不存在的包也会成功；不区分这两件事，`profile remove` 就没法把写错的名字报出来。
