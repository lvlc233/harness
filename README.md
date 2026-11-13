# Harness

独立 Agent Harness。核心循环、上下文、模型适配、工具、权限、运行管理与持久记录由本仓库负责。CLI、TUI、Web UI 和 App 都是它的客户端。

## 产品主路径

交付的不是功能清单，是几条能独立走通的用户路径；[全量需求](docs/requirements.md) 只判边界和查漏，不当待办队列。

1. **本机一轮**：`harness run` 起一轮，模型读文件、改文件、跑命令；需要审批时停住等人，允许后继续，拒绝作为工具错误回给模型；结果落盘。
2. **中断与续接**：运行中 `cancel` 或 Ctrl-C 停止；重启后 `resume` 回到原记录继续，`fork` 按消息位置分叉，两者都不重放历史副作用。
3. **多项目回查**：`bind` 绑定目录，`list` 列运行，`search`、`tree`、`usage`、`output` 回查记录与花费。
4. **归档往返**：`export` 带出一条运行，`import` 带回；`diagnose` 在服务未启动时检查配置。
5. **Web 工作台**：`npm start` 在 `127.0.0.1` 同源提供构建后的 Web 客户端；会话、流式回复、审批、文件与 diff、目标、后台任务、统计与分享走同一份运行记录。

一条路径算完成，要有真实运行留档（输出、截图或记录）；类型检查与测试通过只是准入。五条同时成立才算产品完整，一条走通不算。

## 运行

本地源码安装可执行 `npm install -g .`，随后使用 `harness help`、`harness serve`。命令包装与 npm 脚本调用同一 CLI；需要 Node.js 和运行时 TypeScript 加载器依赖，不是独立二进制。仓库尚未发布到 npm。

打包安装后默认工作目录为调用目录，配置与运行记录位于用户的 `~/.harness`；源码 Git 仓库运行继续使用仓库 `.local`。可通过 --cd 与 HARNESS_CONFIG/HARNESS_STORAGE 覆盖。

需要 Node.js 22+，文件搜索需要本机 ripgrep。

```powershell
npm ci
npm run check
npm test
npm start
npm run harness -- help
```

`npm start` 会先把 `clients/web` 构建到 `clients/web/dist`，再由本机服务同源提供。只调接口或准备打包时先运行 `npm run web:build`；开发客户端可用 `npm run web:dev`（Vite 代理到 `HARNESS_URL`，默认 `http://127.0.0.1:4173`）。Web 验收使用一个本地决定性模型模拟器，不请求真实供应商：

```powershell
npm run web:e2e
```

产物与宽窄截图在 `tmp/web-e2e/`；测试本身在 `clients/web/e2e/`。

默认项目目录为本仓库，配置在 `.local/harness.config.yml`，运行存储在 `.local/native-harness`；可用环境变量覆盖。模型配置与限制见 [内核协议](docs/kernel.md)。

服务启动后，可以用同一项目 ID 绑定目录并执行：

```powershell
npm run harness -- bind --workspace my-project --path G:/work/my-project
npm run harness -- run "查看项目并说明下一步" --workspace my-project --format ndjson
npm run harness -- list --workspace my-project
```

运行 ID 写入 stderr；工具需要审批时，用 `respond` 命令明确批准或拒绝。`resume` 续接原始记录，`fork` 按消息位置分叉；两者不重放历史调用。`export`/`import` 提供 JSON 归档往返，`search`、`tree`、`usage` 和 `output` 用于回查。完整参数见 [CLI 协议](docs/cli.md)。

`npm run harness -- diagnose --format json` 可在服务未启动时检查配置，不请求模型。通过 `HARNESS_PROFILE` 选择配置组合；`toolPolicy` 设置更严格的工具限制，`outputSchema` 校验最终 JSON。运行与工具预算见内核文档。

## 源码

`scripts/kernel/` 是模型与工具循环；`scripts/` 包含运行服务、项目管理和 CLI；`runtime/` 是终端执行层；`src/domain/` 是当前协议类型与纯逻辑；`tests/` 验证内核与服务。`clients/` 放客户端，不能成为核心运行能力的归属。

`clients/web/` 是 Web 客户端：React + TypeScript + Vite，只调用 `/api/harness`，不维护第二份运行事实。构建结果由 `scripts/local-server.ts` 同源提供；服务端只额外暴露静态资源、模型列表与能力标记。客户端结构和接口边界见 [Web 客户端](docs/web.md)。

[全量需求](docs/requirements.md) 是范围依据；[仓库关系和迁移限制](docs/repository-boundary.md) 说明归属边界。

## 当前限制

Web 客户端只监听 `127.0.0.1`，走同源请求，没有 token 鉴权；附件、语音、桌面客户端和 IDE 集成尚未接入。运行记录、审批与文件检查点仍只在本机。E2E 使用决定性模型模拟器；接真实供应商需要自备凭据，跨供应商 UI 路径未在自动验收里覆盖。能力边界以 [验收证据](docs/acceptance.md) 为准；测试通过不代表未列出的能力已交付。没有 OS 沙箱，不把宿主终端当成隔离环境。
