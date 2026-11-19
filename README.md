# New

这个产品的名字叫New Harness，其核心观点在于，任何的Agent的组织模式和表现模式都应该由一个harness构建出来。

因此这个Harness首先要保证高质量的底层支持，以提供后续任何活动的可扩展性，其次是对模型组织方式和Agent harness表现的可扩展性、甚至是构建性，即通过这个harness可以及其快速的构建任意特化harness1能力。

当前处于重建阶段。`src/` 提供 Run 内核、Agent Loop 和可选的 [Harness 能力](docs/capabilities.md)。Web 工作台与 CLI 的旧实现保存在 `old/`。下面关于工作台、安装和命令的说明描述迁移前的形态。


## Web 工作台

`clients/web` 是独立设计的 Web 前端。主对话通过 `/api/harness` 使用真实 Harness 运行，回复、工具调用、审批与状态来自服务运行记录。文件视图读取绑定项目的目录和文本。任务、洞察、扩展视图以及默认终端仍使用演示数据。运行事实归 Harness 服务所有。

选择已绑定的工作区后，点击「新建 Harness」可打开项目对话工作台。它组合主对话和项目文件侧栏。服务保存实例与项目的绑定，浏览器记住选中的实例。

```powershell
npm --prefix clients/web install
npm run web:dev      # http://127.0.0.1:5178
npm run web:check
npm run web:build
```

要使用本地工作台，先运行 `npm run web:build`，再按下文配置并启动 Harness 服务，然后打开 http://127.0.0.1:4173/。在会话页直接填写任务并发送，运行会交给本机服务；回复、工具调用、审批与状态实时出现在会话中。运行等待响应时，可在会话里批准本次操作或拒绝，也可以直接在输入框回答。需要中止排队中、运行中或等待响应的任务时，点击输入区的停止按钮。构建后的工作台和运行接口由同一服务提供。开发时可继续使用端口 5178 的同源代理。尚未构建工作台时，CLI 与 API 仍可独立使用。

发起运行时可选择「计划模式」，由内核限制写入、终端和网络等操作。真实运行记录显示服务采用的模式，以及从已保存的工具结果提取的计划和步骤状态。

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

`src/` 依赖只能向下：

```
contract ← kernel ← service ← cli
     ↑
   loops / capabilities / tools / providers
```

| 目录 | 职责 |
|---|---|
| `src/contract/` | Run 的协议：状态、快照、执行函数形状。不依赖任何实现 |
| `src/kernel/` | 内核：Run 的状态机与落盘端口 |
| `src/loops/` | 组织方式：agent 循环等可替换策略 |
| `src/capabilities/` | 可装配能力：计划、权限和隔离执行 |
| `src/tools/` | 工具绑定、参数校验与调用调度 |
| `src/providers/` | 模型工具协议的声明、调用与结果转换 |
| `src/service/` | 组合根 |
| `src/cli/` | 命令入口 |

内核是 Run；`loops` 是插在 Run 上的策略，和模型适配、工具执行平级。新增文件放哪层、哪些落位不许改，见 [AGENTS.md](AGENTS.md#源码分层)；边界由 `tests/boundary.test.ts` 守。

`old/` 是迁移前的完整副本，不参与编译。

[仓库关系和迁移限制](docs/repository-boundary.md) 说明归属边界。

## 当前限制

默认终端使用宿主用户权限。可配置 Docker 终端和 Docker MCP 隔离；文件工具、网络工具与 stdio MCP 的执行位置见运行记录中的 executionPolicy.channels。默认沿用本机信任模式；设置 HARNESS_SERVICE_TOKEN 后启用本机单主体认证，Web 先打开 http://127.0.0.1:4173/auth 登录。令牌持有者可访问全部项目与审批。
