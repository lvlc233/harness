# Harness

独立 Agent Harness。核心循环、上下文、模型适配、工具、权限、运行管理与持久记录由本仓库负责。CLI 与 TUI 接运行协议。

## Web 工作台

「本地 Harness 运行」面板会显示服务配置的模型以及服务是否接收新运行。启动服务或修复存储后，可点击「重新检查服务」，继续使用当前页面。

`clients/web` 是独立设计的 Web 前端。主对话通过 `/api/harness` 使用真实 Harness 运行，回复、工具调用、审批与状态来自服务运行记录；任务、文件、洞察、扩展视图仍用浏览器本地演示数据。会话页的「本地 Harness 运行」通过独立 HTTP 适配层访问真实服务。运行事实归 Harness 服务所有。

```powershell
npm --prefix clients/web install
npm run web:dev      # http://127.0.0.1:5178
npm run web:check
npm run web:build
```

要使用本地工作台，先运行 `npm run web:build`，再按下文配置并启动 Harness 服务，然后打开 http://127.0.0.1:4173/。点击「本地 Harness 运行」，从列表选择已绑定的工作区，或展开「绑定新工作区」并填写新的工作区 ID 和本机目录的绝对路径。确认绑定后会选中该工作区，核对目录后即可填写任务并发起运行。面板显示服务返回的运行 ID、事件、回复和状态，可用同一 ID 回查。选定工作区后也可点击「加载近期运行」，查看最近十条记录并选择一条继续查看。运行等待响应时，可在面板查看请求详情、批准本次操作或拒绝，也可直接提交所需输入。需要中止排队中、运行中或等待响应的任务时，点击「停止运行」并确认。 对支持补充指令的活跃任务，可发送新的指令，并查看服务记录的排队与交付状态。已结束的运行可先「预览续接」，核实任何结果未知的工具调用，再填写后续指令创建一条新运行。续接计划模式时默认继续计划，服务允许运行执行模式时也可明确选择「转入执行」，沿用原计划和审批权限。构建后的工作台和运行接口由同一服务提供。开发时可继续使用端口 5178 的同源代理。尚未构建工作台时，CLI 与 API 仍可独立使用。

发起运行时可选择「计划模式」，由内核限制写入、终端和网络等操作。真实运行记录显示服务采用的模式，以及从已保存的工具结果提取的计划和步骤状态。

结束的运行可点击「查看用量」，查看提供方报告的 token 数和服务已记录的费用。费用未完全记录时，面板会标明已知小计或费用未知。

## 运行

本地源码安装可执行 `npm install -g .`，随后使用 `harness help`、`harness serve`。命令包装与 npm 脚本调用同一 CLI；需要 Node.js 和运行时 TypeScript 加载器依赖，不是独立二进制。仓库尚未发布到 npm。

要生成包含 Web 工作台的本地安装包，在源码目录运行：

```powershell
npm --prefix clients/web ci
npm run web:build
npm pack
```

在目标机器上用 `npm install -g ./harness-0.1.0.tgz` 安装，将文件名替换为 `npm pack` 输出的名称。配置运行服务后执行 `harness serve`，再打开 http://127.0.0.1:4173/。安装包包含构建好的工作台，目标机器只需 Harness 的运行依赖。未构建工作台也可打包供 CLI 和 API 使用。

打包安装后默认工作目录为调用目录，配置与运行记录位于用户的 `~/.harness`；源码 Git 仓库运行继续使用仓库 `.local`。可通过 --cd 与 HARNESS_CONFIG/HARNESS_STORAGE 覆盖。

需要 Node.js 22+，文件搜索需要本机 ripgrep。

```powershell
npm ci
node bin/harness.mjs diagnose --format json
```

默认项目目录为本仓库，配置在 `.local/harness.config.yml`，运行存储在 `.local/native-harness`；可用环境变量覆盖。先按 [内核协议](docs/kernel.md) 配置模型和凭据。`diagnose` 不请求模型，不能验证模型服务是否可达。

在仓库根目录启动服务，并保持该终端运行：

```powershell
npm start
```

打开另一个终端，在仓库根目录执行以下命令。将路径替换为要操作的已有目录的绝对路径；绑定与运行使用相同的项目 ID：

```powershell
node bin/harness.mjs bind --workspace my-project --path G:/work/my-project
node bin/harness.mjs run "查看项目并说明下一步" --workspace my-project
node bin/harness.mjs list --workspace my-project
```

默认文本格式适合直接阅读；集成程序需要实时事件时可为 `run` 添加 `--format ndjson`。运行 ID 写入 stderr，下面将它保存为变量后回查和预览续接（替换示例值）：

```powershell
$runId = "替换为运行ID"
node bin/harness.mjs show $runId
node bin/harness.mjs audit $runId
node bin/harness.mjs resume $runId --preview
```

续接前检查记录和预览；若工具调用结果未知，先核对实际副作用。确认后可续接：

```powershell
node bin/harness.mjs resume $runId --prompt "继续分析这个项目"
```

`resume` 续接原始记录，`fork` 按消息位置分叉；两者不重放历史调用。工具需要审批时，在另一个终端替换 ID 并明确响应，只批准已确认的请求，例如批准一次：

```powershell
$runId = "替换为运行ID"
node bin/harness.mjs respond $runId --request "替换为请求ID" --decision allow-once
```

要拒绝则将 `allow-once` 改为 `deny`。`export`/`import` 提供 JSON 归档往返，`search`、`tree`、`usage` 和 `output` 用于回查。完整参数见 [CLI 协议](docs/cli.md)。

`node bin/harness.mjs diagnose --format json` 可在服务未启动时检查配置，不请求模型。通过 `HARNESS_PROFILE` 选择配置组合；`toolPolicy` 设置更严格的工具限制，`outputSchema` 校验最终 JSON。运行与工具预算见内核文档。

## 源码

`scripts/kernel/` 是模型与工具循环；`scripts/` 包含运行服务、项目管理和 CLI；`runtime/` 是终端执行层；`src/domain/` 是当前协议类型与纯逻辑；`tests/` 验证内核与服务。

[仓库关系和迁移限制](docs/repository-boundary.md) 说明归属边界。

## 当前限制

没有 OS 沙箱，不把宿主终端当成隔离环境。
