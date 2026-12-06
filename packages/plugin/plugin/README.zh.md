---
description: "本地插件平台：内容哈希工件、可恢复的安装/升级/删除事务、可复现锁文件、依赖拓扑，以及注册点的工具/服务权限校验。"
kind: "package-reference"
---

# @new-harness/plugin

[English](README.md) | 中文

## Summary

`@new-harness/plugin` 是 `ctx.plugins` 背后的本地插件平台。插件包是内容哈希工件：`<home>/plugins/<name>/plugin.json` 声明 name、version、entry、dependencies 与 `permissions.tools` / `permissions.services`；加载器校验哈希、按依赖拓扑排序、校验版本，并在注册点执行两份权限声明。安装、升级、降级、删除都走可恢复事务（`plan → stage → verify → activate → commit`，带 write-ahead journal），已提交状态写入 `<home>/plugins/plugins.lock.json`。缺依赖、版本不满足、成环、清单损坏、live 文件被改、声明与实际注册不一致都明确失败，不静默跳过。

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
    .staging/              # 事务暂存（临时）
    .trash/                # 提交时被替换的旧版本（临时）
    .install-journal.json  # 崩溃恢复用的 write-ahead journal（临时）
    alpha/
      plugin.json
      index.mjs
    beta/
      plugin.json
      index.mjs
  plugins.json             # { "disabled": ["beta"] }
  plugins/plugins.lock.json # 已提交工件与内容哈希
```

`plugin.json`：

```json
{
  "name": "beta",
  "version": "1.2.0",
  "entry": "index.mjs",
  "description": "可选的一句话",
  "dependencies": { "alpha": "^1.0.0" },
  "permissions": {
    "tools": ["beta_lookup", "beta_write"],
    "services": ["beta_cache"]
  }
}
```

- `name` 必须等于安装目录名；`version` 是 `MAJOR.MINOR.PATCH`（预发布后缀可解析，但比较时忽略）；
- `entry` 是包内相对路径，必须以 `.mjs`/`.js` 结尾，不能越出包目录；
- `dependencies` 只能指向其他**已安装插件包**；支持 `*`、精确版本、`^`、`~`、`>`/`>=`/`<`/`<=` 与空格 AND；`||` 与 hyphen range 拒绝；
- `permissions.tools` 与 `permissions.services` 必填（空数组合法）。工具在 `ctx.tools.declare()` 处精确检查；服务在 `ctx.provide`/`ctx.accessor`/`ctx.mixin` 处检查。插件不能在声明之外注册。
- 未知字段直接失败：顶层只允许 `name`、`version`、`entry`、`description`、`dependencies`、`permissions`；`permissions` 只允许 `tools` 与 `services`。拼错字段会在加载/启用/安装时失败，不会带着空权限继续。

入口模块导出 `apply(ctx, api)`（或默认函数）。`api.declareTool(agent, definition)` 注册 scoped 工具；直接调 `ctx.tools.declare()` 也可以，两者都计入权限并在禁用/重载时移除。

### CLI

```text
new-harness plugins list [--json]
new-harness plugins install <local-dir>
new-harness plugins add <npm-spec>
new-harness plugins remove <name>
new-harness plugins enable <name>
new-harness plugins disable <name>
new-harness plugins reload <name>
```

`--home` / `--profile` 与其他命令一致。命令只挂行、不打开会话。`install` 对本地目录执行安装事务。`add` 通过 `npm pack <spec> --ignore-scripts` 获取 npm tarball，解包后递归安装缺失的插件依赖，再走同一安装事务；registry/tag/range/auth/proxy 由 npm 解析。`remove` 执行删除事务，依赖方在重建后变 blocked。`enable`/`disable` 更新 `plugins.json.disabled`；`reload` 按依赖顺序重建全部插件。

### API

`GET /api/plugins` 返回 `{ plugins }`，每行含 `name`、`version`、`status`、`error`、`description`、`dependencies`、`permissions`、`contentHash`、`source`（`installed`/`dev`）；状态为 `loaded`、`failed`、`disabled`、`blocked`。`POST /api/plugins/install` 只接受 `{ path }`（本地目录）或 `{ spec }`（npm spec）之一；`POST /api/plugins/remove { name }`，以及既有 `/reload`、`/enable`、`/disable`（body `{ name }`）。Web 插件页提供同样动作，并有本地目录/registry 来源选择。

## Understand the implementation

### 工件、事务与锁文件

`readArtifact(sourceDir)` 读取清单、解析入口，并对包内所有常规文件按排序后的相对路径计算 SHA-256；符号链接直接拒绝。锁文件 `<home>/plugins/plugins.lock.json` 按 name 记录 `{ version, contentHash, entry, dependencies }`，键固定排序、两空格 JSON，同一组工件在不同 home 生成逐字节相同的锁。

安装先跑只读的 `planInstall()`（install/upgrade/downgrade/replace/noop），再暂存到 `plugins/.staging/<uuid>`，重新校验哈希、清单、依赖范围与强制版本方向，把旧 live 移到 `plugins/.trash`，rename 暂存目录到 live，最后写锁文件作为提交点。任何失败都回滚。`.install-journal.json` 让下一次 `load()` 或事务在进程被杀后前滚或恢复旧 live 工件。live 目录只会是完整旧工件或完整新工件。

### 发现、依赖与顺序

加载器扫描 `plugins/`：只有带 `plugin.json` 的子目录是插件，其余忽略。对已安装包重算内容哈希，live 文件与锁不一致就报 `failed`。收集清单后校验依赖：缺失、范围不满足、依赖被禁用、自依赖都是错误；DFS 检查环，环上每个节点标 `dependency cycle`；错误沿依赖边传播为 `blocked by dependency ...`。加载顺序是依赖拓扑（依赖先，同层按名字）。每次 `load()` 先卸载旧实例再重建整张表。

### 权限

交给插件的 context 是 scoped 且带注册点检查的。`ctx.tools.declare()`（含 `api.declareTool`）记录工具名并立即对照 `permissions.tools`；`ctx.provide`、`ctx.accessor`、`ctx.mixin` 对照 `permissions.services`。注册未声明的工具/服务直接抛错。`apply()` 返回后，加载器再对声明的工具集合与实际注册集合做精确比对，缺失或多出都会卸载插件。关闭 scope 后迟到的异步注册以 `scope is closed` 拒绝。这是注册契约，不是 OS 沙箱：代码仍在宿主进程里，能做宿主能做的事。

### 生命周期

- `load()`：恢复中断事务 → 发现 → 校验哈希 → 校验依赖 → 按拓扑加载；
- `enable(name)`：已加载时幂等；否则检查依赖已安装、范围满足、未被禁用且已加载，再写 disabled 列表并 apply；
- `disable(name)`：有已加载包依赖它时拒绝并列出依赖方；否则写 disabled 并卸载；
- `install(sourceDir)`：先只读计划，再走上述事务；同名升级/降级允许，同一工件为 noop；
- `installFromRegistry(spec)`：`npm pack spec --ignore-scripts` 到临时目录，解包并拒绝路径穿越/符号链接，递归安装缺失插件依赖（检测环），再走同一事务；`installed` 依赖在前、顶层在后；
- `remove(name)`：事务删除已安装包；不级联依赖方；
- `reload(name)`：按依赖顺序重建全部插件，没有单插件热替换。

`plugins.json` 的 disabled 列表与锁文件都是跨进程读-改-写，使用 [`@new-harness/atomic-write`](../../util/atomic-write/README.md) 的锁与原子替换。

### 与 DSH 的差异

DSH 的 plugin-manager 在 profile 里管理 pnpm bundle，包含 registry 安装、依赖构建脚本、签名/来源与 HMR。本包管理 `<home>` 下的本地工件，也通过 `npm pack --ignore-scripts` 获取 npm 包：内容哈希、可复现锁、事务安装/升级/删除、递归插件依赖与注册点权限检查。它不执行构建脚本、不验证签名/来源。

## Further Exploration

- [`@new-harness/bundle-host`](../../bundle/host/README.md) — `plugins` 行创建 `PluginHost` 并调用 `load()`。
- [`@new-harness/host-api`](../../host/api/README.md) — `/api/plugins*` 路由。
- [`apps/cli`](../../../apps/cli/README.md) — `plugins` 子命令。

## Model Experience

### 模型看到什么

插件注册的工具 schema 进入请求；加载状态与错误留在宿主（harness 的 `plugins` 结果、CLI/Web 列表），不进入对话。坏插件不会让宿主启动失败，模型也不能自动修复。

### Token 影响

取决于插件注册什么；额外工具 schema 进入每次请求。

### KV Cache 影响

取决于插件注册什么；启停插件可能改变后续工具声明。

## Known Limitations and Deferred Work

- **任意代码，没有 OS 沙箱。** 插件在宿主进程里运行，拿到 scoped context，但仍可使用动态 import/eval 与宿主进程能力。权限只约束注册点，不约束文件/网络/进程。
- **不做构建脚本、签名或来源验证。** `npm pack --ignore-scripts` 不执行生命周期脚本；tarball 不做签名验证；registry auth/proxy 来自 npm 配置；插件代码仍是宿主进程任意代码。
- **权限只覆盖注册点。** 通过 `ctx.use` 传入的组件内部间接注册的服务不会被本包复核；scope 关闭后的异步注册被拒绝而不是补登记。
- **依赖只指向插件包。** 依赖图只知道 name/version 与文档里的范围子集，不处理 peer 依赖或引擎兼容。
- **版本范围是子集。** 不支持 `||`、hyphen range、`1.x` 这类通配；预发布后缀可解析但比较时忽略。
- **没有 HMR 与单插件热替换。** `reload` 卸载并重跑所有已启用插件；文件监听、热替换、撤销插件进程/文件副作用不在范围内。
- **状态优先级。** 同时 disabled 且有依赖错误时显示 `blocked`（依赖原因先于 disabled）。
- **管理面是宿主级信任。** 能写 `<home>/plugins` 或调用 `/api/plugins/install|remove` 的人拥有宿主级权力；API 的鉴权/loopback 是唯一边界。

## Dev Note

清单是安装与注册契约，不是安全边界。平台把哈希、锁、事务、依赖错误与权限不一致做成可观察事实，而不是跳过或让宿主启动失败。构建脚本审批、签名/来源、HMR 与 OS 隔离仍是后续工作。
