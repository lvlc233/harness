---
description: "本地插件包：<home>/plugins/<name>/plugin.json 清单、依赖拓扑、工具权限校验、安装/卸载与启停生命周期；兼容旧的裸 .mjs。"
kind: "package-reference"
---

# @new-harness/plugin

[English](README.md) | 中文

## Summary

`@new-harness/plugin` 把 `<home>/plugins/` 变成有清单的插件包目录：每个 `<name>/plugin.json` 声明 name、version、entry、dependencies 与 permissions.tools；`PluginHost` 在加载期解析清单、按依赖拓扑排序、校验版本范围与工具权限，并暴露 load/reload/disable/enable/install/remove。缺依赖、版本不满足、成环、清单损坏、工具声明与实际注册不一致都在加载期给出明确状态与错误文本，不静默跳过。旧版裸 `<home>/plugins/*.mjs` 仍然加载（无清单、无依赖/权限校验），但不能用 install/remove 管理；这是明确的兼容选择，不迁移删除。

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

### 目录布局

```text
<home>/
  plugins/
    alpha/
      plugin.json
      index.mjs
    beta/
      plugin.json
      index.mjs
    legacy-tool.mjs        # 旧版裸文件，仍然加载
  plugins.json             # { "disabled": ["beta"] }
```

`plugin.json`：

```json
{
  "name": "beta",
  "version": "1.2.0",
  "entry": "index.mjs",
  "description": "optional one-liner",
  "dependencies": { "alpha": "^1.0.0" },
  "permissions": { "tools": ["beta_lookup", "beta_write"] }
}
```

- `name` 必须与目录名一致；`version` 是 `MAJOR.MINOR.PATCH`（可带预发布后缀，比较时忽略）；
- `entry` 是包内相对路径，必须以 `.mjs`/`.js` 结尾且不能越出包目录；
- `dependencies` 只能依赖其它**插件包**（不是裸文件），版本范围支持 `*`、精确版本、`^`、`~`、`>`/`>=`/`<`/`<=` 以及空格分隔的 AND；`||` 与区间写法不支持；
- `permissions.tools` 必填（可为空数组）：加载后与插件实际注册的工具名**精确比对**，多一个或少一个都让该插件加载失败。
- 未知字段直接报错：清单顶层只允许 `name`、`version`、`entry`、`description`、`dependencies`、`permissions`，`permissions` 内只允许 `tools`；拼错字段（如 `permisions`、`dependecies`）会让加载/启用/安装失败，而不是带着默认空权限/空依赖继续。

入口模块导出 `apply(ctx, api)`（或 default 函数）。`api.declareTool(agent, definition)` 注册 scoped 工具；直接 `ctx.tools.declare()` 也可，两者都会被权限校验统计，并在禁用/重载时撤回。

### CLI

```text
new-harness plugins list [--json]
new-harness plugins install <local-dir>
new-harness plugins remove <name>
new-harness plugins enable <name>
new-harness plugins disable <name>
new-harness plugins reload <name>
```

`--home` / `--profile` 与其它命令一致。命令只组装行、不打开会话。`install` 把本地目录复制到 `<home>/plugins/<manifest.name>`（不覆盖已存在的包）；`remove` 删除已安装包目录；`enable`/`disable` 写 `plugins.json.disabled`；`reload` 按依赖顺序重建全部插件。

### API

`GET /api/plugins` 返回 `{ plugins }`，每行含 `name`、`version`、`status`、`error`、`kind`（package/legacy）、`description`、`dependencies`；状态可能是 `loaded`、`failed`、`disabled`、`blocked`。`POST /api/plugins/install { path }`、`POST /api/plugins/remove { name }`、以及既有的 `/reload`、`/enable`、`/disable`（body `{ name }`）。Web 插件页继续用列表与启停/重载动作；安装/删除目前只有 API 入口。

## Understand the implementation

### 发现、依赖与加载顺序

扫描 `plugins/`：有 `plugin.json` 的子目录是插件包，`.mjs`/`.js` 文件是 legacy 插件；其它目录忽略。先收集所有有效清单，再校验依赖：缺失、版本不满足、被禁用、自依赖都记为错误；随后在清单间 DFS 检测环，环上所有节点报 `dependency cycle`；错误再沿依赖边传给依赖方（`blocked by dependency ...`）。加载顺序由依赖拓扑决定（依赖先、同层按名字），legacy 文件最后按名字加载。每次 `load()` 先卸载旧实例再重建整张表，因此重复 load/reload 不会泄漏作用域。

### 权限

插件拿到的 `tools` 被包一层：每次 `ctx.tools.declare()` 都记录工具名与 disposer。`apply()` 返回后比对 `permissions.tools`，缺失与多余分开列在错误里（例如 `declared but not registered: x; registered but not declared: y`），并立即卸载该插件、撤回已声明工具。`apply` 返回之后才异步注册的工具不参与这次校验（见 Limitations）。

### 生命周期与安装

- `load()`：发现 + 校验 + 拓扑加载；返回统一状态；
- `enable(name)`：已经 loaded 时幂等返回；否则重新检查依赖是否 installed、版本满足、未被禁用、已 loaded，再写 disabled 列表并 apply；
- `disable(name)`：有已加载的插件包依赖它时拒绝并列出依赖方；否则写 disabled 并卸载；
- `install(sourceDir)`：读取源清单（目录名可与 manifest.name 不同，落盘用 manifest.name），复制目录、默认启用、重建；
- `remove(name)`：只删插件包目录；依赖方在重建时变 blocked；legacy 文件不能通过 remove 删除；
- `reload(name)`：v1 重建全部插件（依赖顺序），不做单插件热替换。

`plugins.json` 的 disabled 列表是跨进程读-改-写：在 `<home>/plugins.json.lock` 上持锁读当前内容、修改、再用原子写替换，避免两个宿主进程各自用陈旧列表覆盖对方。锁/原子写细节见 [`@new-harness/atomic-write`](../../util/atomic-write/README.zh.md)。

### 与 DSH 的差异

DSH 的 plugin-manager 管理 profile 的 pnpm 组合包、注册表安装、HMR 与依赖构建脚本；本包管理 `<home>` 下的本地插件目录，`install` 只接受本地目录复制，没有注册表、锁文件、HMR 或构建脚本审批。依赖与版本校验在加载/启用期完成，不下载任何东西。

## Further Exploration

- [`@new-harness/bundle-host`](../../bundle/host/README.md)——`plugins` 行创建 `PluginHost` 并调用 `load()`。
- [`@new-harness/host-api`](../../host/api/README.md)——`/api/plugins*` 路由。
- [`apps/cli`](../../../apps/cli/README.md)——`plugins` 子命令。

## Model Experience

### What the model sees

插件注册的工具及其 schema 进入请求；加载器的状态与错误只出现在宿主（harness 的 `plugins` 结果、CLI/Web 列表），不进入对话。坏插件不会让宿主启动失败，也不会被模型自动修复。

### Token effect

取决于插件声明的工具；额外工具 schema 会进入每次请求。

### KV Cache effect

取决于插件注册了什么；插件启停可能改变后续请求的工具声明。

## Known Limitations and Deferred Work

- **任意代码，无沙箱。** 插件在宿主进程内运行，拥有完整 context；清单只是安装/依赖契约，不是权限沙箱。
- **权限只覆盖工具名。** 不校验服务、事件、网络或文件访问；只覆盖 `apply()` 期间通过 `ctx.tools.declare()`（含 `api.declareTool`）注册的工具，之后异步注册的工具不参与本次比对。
- **依赖只指向插件包。** legacy 裸文件不能被依赖；依赖图只按 name/version，不解析传递依赖的 peer 或引擎兼容性。
- **版本范围是子集。** 不支持 `||`、区间 `a - b`、通配符 `1.x`；预发布后缀参与解析但比较时忽略。
- **install 只复制本地目录。** 没有注册表、git、tarball、锁文件、完整性校验或构建脚本；源目录里有什么就复制什么。不覆盖已安装包，升级需先 remove 再 install。
- **remove 不级联删除依赖。** 依赖方会变 blocked，需要手动处理；legacy 文件只能手动删。
- **reload 重建全部。** 不做单插件热替换、文件监听或 HMR；重载会短暂卸载并重新执行所有启用插件，插件的进程/文件副作用撤销不了。
- **状态优先级。** 同一插件既被禁用又有依赖错误时，列表显示 `blocked`（依赖原因优先于 `disabled`），便于看出为什么不能启用。
- **没有签名/来源校验。** 任何能写 `<home>/plugins` 的人都能改插件代码；能调用 `/api/plugins/install|remove` 的客户端等同于宿主权限，API 的鉴权/loopback 限制是唯一边界。

## Dev Note

清单是安装契约而不是安全边界。实现刻意把「权限不一致」「依赖阻塞」「清单损坏」都变成可观察状态，而不是静默跳过或让宿主启动失败；legacy 裸文件保留是为了不在这一版强行迁移用户文件。DSH 的注册表/HMR/构建审批不在 v1 范围内，README 已明确取舍。
