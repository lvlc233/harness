# 命令行协议

先在 Harness 仓库根目录执行 npm start，另一个终端使用 `node bin/harness.mjs <command>`。

chat [--workspace id] [--permission ask|workspace|full] 是 clients/terminal 下的文本客户端，需真实 TTY；逐轮通过 resume 接续，展示流式文本并收集审批/问题回答。/exit 退出，Ctrl-C 取消当前运行。客户端无本地调度事实。不宣称全屏 TUI、快捷键体系或所有取消竞态均已验收。

真实 TTY 中无参数启动默认进入 chat；无 TTY 时继续输出帮助。chat --resume <运行ID> 可在下一条输入时从指定历史记录续接，沿用源记录的项目与权限，不通过 --workspace/--permission 改写历史绑定。源记录必须处于终态；活动运行需先 cancel 后再继续。

`chat --route <路由名>` 为首轮选择命名主路由，后续轮次及 `/compact` 沿用该路由。命名路由固定模型。若同时使用 `--resume`，指定路由必须与原记录一致。`chat --require-terminal-sandbox` 要求 Docker 终端后端，续接时原记录必须已注明使用 Docker，服务也会检查当前后端。

chat 与 CLI text 事件输出会去除 ANSI/OSC 及终端控制字符，保留普通换行和 tab，避免模型或工具内容控制终端。JSON/NDJSON、输出文件和 transcript 保留原文；显示过滤不改变历史事实。

也可用 `node bin/harness.mjs serve` 启动同一原生服务；配置、存储锁、监听地址与信号关闭流程与 npm start 共用实现，不启动第二套内核。

serve 和 diagnose 支持 --cd <目录>、--profile <名称>。命令参数优先于 HARNESS_WORKSPACE/HARNESS_PROFILE，目录按调用进程位置解析；不会修改进程环境变量或写回配置。其他客户端命令继续连接已运行服务，不通过这些参数偷偷切换服务配置。

diagnose [--format json] 不需要启动服务，打印当前进程环境解析的配置、版本、目录、限制与能力。仅报告凭据是否存在，不打印密钥、MCP 参数或环境变量；端点移除用户信息和查询参数。不会请求模型或验证服务可达性，也不代表已运行服务采用相同配置。输出包含本机路径，适合本地诊断。

`harness diagnose --check-terminal-sandbox` 额外检查配置所选的本机 Docker Linux 引擎与镜像。JSON 字段 `terminalSandboxCheck` 为 `ready` 时退出 0，其他值分别表示未配置（`not-configured`）、引擎不可用（`engine-unavailable`）、引擎或镜像不属于 Linux（`non-linux-engine`、`non-linux-image`）或镜像缺失（`image-missing`），退出 1。检查只读取引擎和镜像元数据，不拉取镜像、不启动容器，也不验证工作区挂载或命令执行。

- run "指令"：创建并跟随运行；run - 从 stdin 读取 UTF-8。
- run 支持 --mode plan|execute：单次选择更严格的计划模式；计划服务拒绝 execute 请求。运行模式写入记录和策略快照，分叉与续接保持计划限制。

- `run --output-schema <文件>` 为单次运行指定 UTF-8 JSON Schema（最多 128 KiB），优先于服务配置。服务在入队前验证 schema，并校验模型的最终 JSON。输出不符合时运行失败。运行记录保留显式 schema，续接、分叉、重试和手动压缩后继续沿用。

- `run --reasoning-effort <档位>` 覆盖 Chat Completions 或 Responses 服务的默认推理档位。显式档位写入运行记录，续接、分叉、重试与手动压缩沿用。接受的档位取决于所用模型。
- `run --require-terminal-sandbox` 要求服务配置 Docker 终端后端。HTTP 客户端在创建运行时传入 `requireTerminalSandbox: true`。宿主终端服务会在创建运行和请求模型前拒绝。此选项只约束终端后端，Docker 引擎和镜像仍在实际启动容器时验证。
- `run --model <ID或别名>` 为新运行选择模型。服务使用已有主供应商，并在运行记录中保存解析后的模型 ID。
- `run --route <路由名>` 使用服务配置的 `primaryRoutes` 命名主路由，适用于新运行。
- `models` 通过 `GET /api/harness/models` 查看运行中服务的默认模型和命名主路由。结果列出协议、费用预算支持、备用端点是否配置及命名路由配置的委派角色。可选路由的 `availableUnderServiceBudget` 表示当前服务总费用配置是否允许选择。此操作只读本机服务配置，不请求模型，也不返回端点地址或凭据。
- `goal-create --route <路由名>` 为目标保存路由名、模型和协议。手动及自动轮次沿用绑定，路由失效或模型、协议变更时拒绝启动。子目标独立选择，未指定时使用服务默认路由。
- `goal-create --require-terminal-sandbox` 为目标及其子目标保留 Docker 终端后端要求。HTTP 创建目标时使用 `requireTerminalSandbox: true`。宿主终端服务会拒绝创建及启动受约束的轮次，包括重启后的第一轮。此约束适用于终端。
- list：列运行，可用 --workspace 限定。
- jobs <运行ID> [--job-id <作业ID>]：查看所属终端作业的持久记录。列表省略输出正文，指定作业 ID 返回结果。仅回查，不启动或重放命令；历史 running 不代表进程当前仍在运行，需结合 runActive 判断。
- project --workspace <id>：查询项目当前绑定的根目录。
- bind --workspace <id> --path <绝对目录>：通过同一 HTTP 项目协议持久绑定目录；有活跃运行时拒绝切换。后续 run --workspace 使用该绑定，旧记录仍保留原 cwd。
- tree [--workspace <id>]：查询运行来源图的扁平节点，包含 parentId、parentAvailable 和 forkMessageIndex，客户端可据此展开。forkMessageIndex 只表示新运行在父记录中的分叉消息索引；普通续接与导入为 null。缺失父记录仍保留来源 ID，不伪造父节点。此为运行谱系，尚非消息级交互树。
- title <id> --title "名称"：设置 1–200 字符的持久标题，列表、搜索、导出使用同一字段；不改变消息正文或最近执行时间。当前只支持用户手动命名，未实现模型自动标题。
- search <text>：按字面文本搜索 prompt 和原始 transcript（含工具名、参数、结果），可用 --workspace 限定；最多返回 100 个运行，含运行 ID、首个命中的 transcript 索引和摘录。prompt 命中时索引为 null。当前在内存扫描，不包含独立输出文件正文。
- show <id>：输出完整 JSON，包括原始 transcript。
- audit <id>：不执行模型/工具地检查 transcript 中调用与结果的配对，返回调用数、结果数、重复调用或孤立结果，以及缺少结果的 unknownOutcomes。未知结局不推断为成功或失败，也不重放；有异常或未知结局时退出1。此检查只核对轨迹结构，不证明工具声明的业务结果真实或任务已完成。
- output <id> --output-id <输出ID> [--offset n] [--limit n]：按字符偏移回读该运行项目范围内的保留输出，单页 1–3000 字符，返回总长度与 nextOffset；也可读取 System context snapshot 活动中的输出 ID。只读访问不启动模型或重放工具。HTTP 对应 GET /api/harness/runs/<id>/outputs/<输出ID>。
- usage <id>：读取带 schemaVersion 的用量汇总，含输入、输出、总 token、已报告/未报告的 assistant 消息数量与已报告压缩数量。普通调用按 transcript 计数，不重复累计展示活动；压缩按本运行事件计数。续接携带的历史消息也在 transcript 汇总内，不能将多个运行结果相加当成账单；历史运行中的压缩事件不随 transcript 继承。当前不是账户计费查询。
- export <id> --format json|md|html：将带 schemaVersion 的原始记录导出到 stdout，可重定向保存。包含 transcript、工具参数与结果、事件。HTML 对原始内容转义；Markdown 根据正文选择围栏长度。此为本地原始归档，未脱敏，不是分享链接。
- import <archive.json>：导入 schemaVersion 1 的 JSON 归档（最多 4 MiB）。只接受终态记录，校验内容和当前项目目录绑定，生成新 ID，resumedFrom 记录来源。导入先持久保存，不启动模型、不执行工具；需要继续时显式 resume。输出保留文件未包含在此 JSON 中，跨存储迁移时 read_output 引用可能不可用。
- events <id>：读取事件直至运行终态。
- cancel <id>：停止指定运行。
- respond <id> --request <request-id> --decision allow-once|deny：明确响应审批。
- respond <id> --request <request-id> --answers <JSON>：提交问题回答。
- retry <id>：以原输入新建运行，会重新执行，使用前核对已有操作。
- steer <id> --prompt "补充指令"：在已开始的运行中排队新指令，不冒充审批；下一次推理前生效。
- `resume <id> --preview`：读取续接资格或阻塞原因、继承的项目与权限、模式、当前可继承的模型、排队指令数，以及没有记录结果的工具调用。只读，不创建运行，不请求模型，不执行工具。实际续接仍需新指令及通过当时的运行限制。
- resume <id> --prompt "后续指令"：从已保存 transcript 续接，保留原记录，不重放历史工具调用。
- resume 可加 --mode execute 明确请求实施已批准计划，省略时保留原计划模式；服务若为 plan 则拒绝提升。原运行不变，新运行记录实际模式与当前策略。普通执行记录在更严格的计划服务中续接时自动收紧，不因历史模式放宽。

- `resume --model <模型 ID 或别名>` 在当前端点切换续接模型。终端聊天完成首轮后，`/model <模型 ID 或别名>` 为下一轮提交同一选项。切换点写入新运行的 transcript。同协议续接、分叉、重试和手动压缩沿用已选模型。启用费用上限时，所选模型须有价目。
- fork <id> --message <索引> --prompt "新指令"：按从零开始的 transcript 消息索引分叉（包含该消息），新建独立会话标识和运行，原记录不变。沿用当前项目与权限；不回滚文件。切在工具调用中间时由恢复协议补 outcome unknown，不重放旧调用。
- resume --workspace <id> --prompt "后续指令"：选择该项目 updatedAt 最近的终态且具有 transcript 的记录，然后执行同一续接协议。找不到时明确失败；不跨项目回退，也不自动接管活跃运行。当前仍要求显式项目 ID，尚无按终端 cwd 自动识别项目的入口。

run 支持 --workspace、--box、--permission ask|workspace|full。连接服务时，可在当前 PowerShell 会话设置 `$env:HARNESS_URL = "http://127.0.0.1:4180"`，后续命令共享该地址。显式 `--url` 优先于 `HARNESS_URL`，两者都只接受本机 HTTP origin，均未设置时使用 `http://127.0.0.1:4173`。 `--format text|json|ndjson` 控制正文、最终原始结果或实时事件。运行 ID 另写 stderr，便于其他终端审批与取消。缺省不会自动批准请求。

`usage` 和 `stats` 会单列供应商报告的 `reasoningTokens`。它们已计入 `outputTokens`，费用和预算均按原输出总数计算。供应商未报告时省略该字段，汇总只累加实际报告的数值。

`status` 的 `modelAdmission` 显示本服务的模型并发上限、占用和排队数量。启用 `modelRequestsPerMinute` 时，还显示滚动窗口内剩余的请求次数和下一个名额的等待毫秒数。每次模型请求尝试均占一个名额，包括重试。

`modelAdmission.providerLimits` 按模型展示最近一次收到的 OpenAI 或 Anthropic 限流响应头。时间字段为 Unix 毫秒。快照可用 `observedAt` 和 `resetAt` 判断时效，服务重启后会重新采集。

退出码：0 成功，1 任务或连接失败，2 参数错误，130 用户中断或停止。事件流意外断开不会把仍在运行的任务视为成功。事件流断开后最多重连三次，通过 after 序号接续同一运行并抑制重复事件；不重新创建任务。序号缺口、格式错误或重连耗尽明确失败，可通过 show/events 再检查原 ID。

事件接口在连接发送缓冲满时暂停写入，等待 drain 后按序号继续读取已保存事件。连接保持一个游标，慢客户端不积累额外事件队列，也不阻塞运行。发送持续阻塞 30 秒时连接关闭，可携带最后收到的 after 序号续读；终态事件发送排空后才正常结束连接。

参数按命令校验：其他命令的选项不能静默忽略；重复选项拒绝。run 可用位置参数或 --prompt 提交指令，两者同时出现时拒绝，避免实际执行的指令与调用者意图不一致。

这里只提供 CLI 接口，不宣称已具备交互 TUI、独立二进制安装或自更新。

文本格式将模型和工具活动及运行终态输出到 stderr，答案正文仍输出到 stdout。

`harness steer <run-id> --prompt <指令>` 返回指令 ID。用 `harness steering <run-id>` 查看队列状态，或用 `harness withdraw-steer <run-id> --instruction <指令 ID>` 撤回仍在排队的指令。已经进入模型上下文的指令无法撤回。运行停止后，未交付项可在续接前撤回。

分叉也接受 fork <id> --message-id <消息ID> --prompt "新指令"，定位稳定消息 ID。--message 与 --message-id 互斥。
