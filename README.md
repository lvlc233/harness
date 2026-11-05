# Harness

独立 Agent Harness。核心循环、上下文、模型适配、工具、权限、运行管理与持久记录由本仓库负责。CLI、TUI、Web UI 和 App 都是它的客户端。

## 运行

需要 Node.js 22+，文件搜索需要本机 ripgrep。

```powershell
npm ci
npm run check
npm test
npm start
npm run harness -- help
```

默认项目目录为本仓库，配置在 `.local/harness.config.yml`，运行存储在 `.local/native-harness`；可用环境变量覆盖。模型配置与限制见 [内核协议](docs/kernel.md)。

## 源码

`scripts/kernel/` 是模型与工具循环；`scripts/` 包含运行服务、项目管理和 CLI；`runtime/` 是终端执行层；`src/domain/` 是当前协议类型与纯逻辑；`tests/` 验证内核与服务。`clients/` 放客户端，不能成为核心运行能力的归属。

[全量需求](docs/requirements.md)、[原始承诺与预设](docs/commitments.md)、[仓库关系和迁移限制](docs/repository-boundary.md) 保留范围与判断依据。

## 当前限制

已有真实内核和 HTTP/CLI 执行链，完整清单尚未实现。Web UI 候选组件已复制到 clients/web/reference，尚未适配成可运行客户端。领域类型仍有作品集迁移带入的冗余，boxId/workspaceId 暂为兼容协议。没有 OS 沙箱，不把宿主终端当成隔离环境。