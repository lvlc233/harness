# Harness

独立 Agent Harness。核心循环、上下文、模型适配、工具、权限、运行管理与持久记录由本仓库负责。CLI、TUI、Web UI 和 App 都是它的客户端。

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

[全量需求](docs/requirements.md)、[原始承诺与预设](docs/commitments.md)、[仓库关系和迁移限制](docs/repository-boundary.md) 保留范围与判断依据。

## 当前限制

已有真实内核和 HTTP/CLI 执行链，完整清单尚未实现。原生服务已有 clients/web/public 独立 Web 工作台；clients/web/reference 仍为未适配的旧组件候选。Web 能力与验收边界见 docs/web.md。领域类型仍有作品集迁移带入的冗余，boxId/workspaceId 暂为兼容协议。没有 OS 沙箱，不把宿主终端当成隔离环境。

逐项范围和证据缺口记录在 [验收工作表](docs/acceptance.md)。目前仍缺完整多协议模型适配、持久后台作业、子代理调度、目标续跑、文件检查点回滚、费用预算、发布更新和完整客户端；当前测试通过不代表这些能力已交付。
