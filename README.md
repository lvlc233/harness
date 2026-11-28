# New Harness

核心体验是不同 agent 模式之间的切换：在我们的 harness 里快速构建不同的体验，而不是快速构建不同的 harness。


- 构成：[docs/项目工程架构开发.md](docs/项目工程架构开发.md)
- 哲学：[docs/Philosophy.md](docs/Philosophy.md)

## 架构

按角色分层，不按包数量组织。

### 入口

`apps/cli`、`apps/web`、`@new-harness/sdk`、`@new-harness/headless` 都只调用 `createHarness`，不复制组装。

### 组装

`@new-harness/base` 挂载服务、工具、会话、模式和宿主共享件。当前是代码组装（`createHarness(options)`），没有 DSH 那种 profile/bundle/patch 配置层。

### agent 模式

一个 preset 文件同时决定：

- system prompt
- provider / model
- 工具 schema 可见面与执行守卫
- 只读
- 最大步数
- 命令审批规则
- sandbox 命令拒绝

入口：CLI `--preset` / `modes`，Web 模式下拉与编辑器；会话元数据记录模式，`--resume` 自动恢复。

### capability seam

每个 seam 都是 definition + provider + consumer，换 provider 不改工具：

| seam | definition | 本地 provider | consumers |
|---|---|---|---|
| 文件系统 | `@new-harness/fs` | `fs-local` | `tool-fs`、`tool-search` |
| 进程 | `@new-harness/subprocess` | `subprocess-local` | `shell-local`、`jobs` |
| shell | `@new-harness/shell` | `shell-local` | `tool-shell` |
| 沙箱 | `@new-harness/sandbox` | `sandbox-local` | `shell-local` |
| 审批 | `@new-harness/approval` | `approval-policy` | `tool-shell`、`jobs` |

注意：`sandbox-local` 是 spawn 前的策略门（root + deny 子串），**不是 OS 隔离**。

### durable session

record 里持久化 `turn/start`、`step/start`、`request/header`、`assistant/attempt`、`tool/result`、`turn/end` 与 usage；JSONL 持久化、轮次投影、fork、resume 都从这些事件派生。

### host / client

`@new-harness/host-api` 拥有 `/api/*` 与 SSE，`@new-harness/host-sessions` 管理当前 harness；`apps/web` 组装、端口、静态服务。

`apps/client` 是工作台前端（React + Vite）：`npm run build:client` 产出 `apps/client/dist`，`apps/web` 优先服务这份产物（dist 不存在时退回旧的 `client.html/css/js` 内联页）。前端数据层走当前 `/api`：

- 会话：`GET/POST /api/session`、`GET /api/sessions`、`GET /api/history`、`GET /api/turns`
- 对话：`POST /api/chat`（SSE：`delta` / `tool` / `tool-result` / `approval` / `error` / `done`）、`POST /api/approval`
- 工作台：`GET /api/status`、`GET /api/models`、`GET /api/tree`、`GET /api/file`
- 其余：`/api/modes`、`/api/plugins`、`/api/subagents`

旧前端里没有对应后端的能力（retry / fork / resume / 会话改名删除）会明确报“当前后端未接入”，不静默假成功。

UI 按挂载点拆成 `@new-harness/client-ui-*` 包：`core`（store/类型/运行时）、`kit`（弹窗与基础件）、`shell`（骨架）、`chat`、`inspector`、`files`、`tasks`、`insights`、`extensions`、`settings`、`terminal`、`palette`。内容区不是静态 import，而是 **UI 行**：每个包导出 `manifest = { id, slot, component }`，`apps/client/src/ui` 负责装配：

- `slot` 只有三种：`stage`（主区域视图）、`overlay`（设置/终端/命令面板）、`inspector`（右侧面板）。
- `resolveRows(defaults, overrides)` 纯函数：按 id 覆盖、`disabled` 删除、`use` 换成另一个已注册行的组件、`order` 排序；每行独立 ErrorBoundary，一行崩不影响其他行。
- 部署期覆盖：在 `apps/client/public/ui.rows.json` 放 `{"rows":[{"id":"terminal","disabled":true}]}`，启动时加载；仓库里的 `ui.rows.example.json` 是示例，改名才生效。
- `shell` 四个组件是骨架，静态 import，不做行。

运行时 UI 插件：`<home>/ui-plugins/*.js`（ESM）由 `apps/web` 服务到 `/ui-plugins/`，页面启动时读 `/ui-plugins/index.json` 并逐个动态 `import()`。插件默认导出：

```js
export default {
  id: 'hello',
  rows: [{
    id: 'hello',
    slot: 'stage',                 // stage | overlay | inspector
    title: '你好',
    render: (props, api) => api.h('div', null, 'hello'),
  }],
}
```

`api` 是 `{ React, h, Fragment }`——宿主 React 19，插件不需要自己打包 React。同 id 覆盖内建行、新 id 追加，之后仍然走 `ui.rows.json` 的覆盖；加载失败只告警跳过，不影响页面。插件是本地受信代码，加载即执行，协议不含沙箱。

### 扩展

`<home>/plugins/*.mjs`、`mcp.json`（tools + resources）、`lsp.json`、skills、presets、commands。

### 仍未完成

- Windows 低完整性写隔离仅覆盖 shell/jobs；读/网络隔离、AppContainer、MCP/LSP/插件隔离仍未做
- 多用户/账号隔离
- session 格式：v1→v2 迁移已完成；没有 v3、格式目录或 sqlite 后端
- 插件生命周期：有显式 reload/disable，缺清单、权限与文件监听
- scoped tools：agent.ctx 是 scope，agent.scopedTools 自动带 scope；模式还不能声明 scoped 工具
- 前端工作台：聊天、会话、文件已接当前后端；tasks/insights/extensions 仍用旧前端的本地数据，workbench 实例与 /api/workbenches 未接后端
- 多 agent：subagent 运行时、delegate、team/workflow、子会话持久化与 parent 元数据已恢复

### 目录约定

- `packages/web` 是抓取/搜索能力，`apps/web` 是宿主；同名不是重复。
- 包统一 `packages/<domain>/<package>`；单包域保留，不为少一层拍平，避免 22 个路径迁移。

## 运行 CLI

```sh
npm install
$env:DEEPSEEK_API_KEY = "..."   # PowerShell；bash 用 export
npm run chat
```

常用选项：

```sh
npm run chat -- --resume
npm run chat -- --session my-session
npm run chat -- --cwd ./project --home ./.harness
```

会话写在 `--home` 指定目录的 `sessions/<id>.jsonl`；默认是当前目录下的 `.harness`。

## 运行 Web

```sh
npm install
npm run web            # 先构建 apps/client，再启动 host
npm run web:serve      # 跳过前端构建，直接用已有 dist 启动
```

打开打印出的地址；`--port`、`--cwd`、`--home`、`--preset` 与 CLI 同名选项一致。默认只绑定 `127.0.0.1`，shell 命令默认拒绝，`--yes` 才允许。前端单独构建用 `npm run build:client`。

打开打印出的地址；`--port`、`--cwd`、`--home`、`--preset` 与 CLI 同名选项一致。默认只绑定 `127.0.0.1`，shell 命令默认拒绝，`--yes` 才允许。







## 一次性运行

```sh
npm run chat -- run "explain the build" --json
```

## 程序化调用

```ts
import { createClient } from '@new-harness/sdk'

const client = await createClient({ onEvent: (event) => {
  if (event.type === 'delta') process.stdout.write(event.text)
} })
const answer = await client.run('hello')
await client.close()
```
