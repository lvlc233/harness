# 自建执行内核

关联清单：ORC-01、MDL-02/03、TOL-01/02、PER-01、SES-02/03、ENT-08。这里记录实现协议与限制，根清单的完整验收口径仍是最终依据。

## 执行归属

`npm start` 启动 `scripts/serve-native.ts`。模型调用、工具循环、参数校验、审批等待与工具执行均由 `scripts/kernel/` 实现。本仓库不调用 DSH SDK 或可执行文件，也不提供旧 DSH 兼容启动入口。

`local-server.ts` 从本项目已有 HTTP 传输按文件搬运后裁剪而来；保留本机 Host/Origin 检查和生产静态资源服务，删除旧 DSH 执行路由。运行管理只依赖 `runtime-contract.ts`。

## 模型与工具

每轮向兼容 Chat Completions 服务提交原始消息与工具 schema。SSE 文本即时发布，工具参数按索引组装；流未完整结束或达到模型输出上限时不能视为成功。工具结果必须返回模型，模型结束后运行管理才在清理完成后发布最终 done。

工具参数由 Ajv 校验，失败不进入审批或执行。read/list/search 限项目目录；write/edit 以真实路径检查边界，覆盖已有文件必须匹配 expected 内容；edit 要求唯一锚点。ask 档文件修改需要单次审批，workspace/full 档允许项目内文件修改。terminal 始终单次审批，以宿主用户身份执行，清除凭据环境变量并限制时间和输出；不是 OS 沙箱。路径检查不能替代操作系统沙箱对恶意并发文件系统变更的隔离。

非法工具调用以 JSON `error` 返回模型，包含 `code` 和 `message`。未知工具与非法参数附带当前 `availableTools` 名称，分别使用 `unknown_tool`、`invalid_arguments`；审批拒绝使用 `permission_denied`。错误作为原调用的工具结果落盘，继续模型循环；不会因未知名称或参数错误进入审批或执行。工具执行错误和审批内部失败分别标为 `tool_execution_failed`、`approval_failed`。

错误消息在序列化前限制长度，超长消息标记 `messageTruncated`；工具名称列表按序列化字符预算限制，`omittedTools` 表示未列出的数量。错误 JSON 不再进入纯文本尾部截断，保持可解析。

审批决定先由运行管理落盘，再交付内核。空审批、错误回答和重复响应不能释放执行。取消清理等待的审批，迟到响应失效。

## 原始记录与恢复

运行文件保存 UI 事件及原始模型 transcript。初始上下文、模型消息和工具结果分别触发检查点；模型工具调用先落盘后执行。副作用完成与结果检查点之间仍有崩溃窗口，所以续接中缺失结果的调用标记为 outcome unknown，不能自动重放。

resume 创建新运行，保留 resumedFrom 与原 transcript；新增用户指令后继续推理，不再次执行历史调用。原运行必须结束且有原始上下文；工作区绑定目录已改变时拒绝续接。服务重启仅将活跃记录标 interrupted，不自动继续。

## 接入配置

默认模型服务沿用项目已有 OpenCode Go，使用 OPENCODE_API_KEY / OPENCODE_GO_API_KEY 或该服务现有本机凭据。自定义 HARNESS_BASE_URL 时不会自动向其他地址发送 OpenCode 凭据；可显式配置 HARNESS_API_KEY。密钥不进入 UI 或运行文件。

环境变量：NONLINEAR_WORKSPACE、HARNESS_STORAGE、PORT、HARNESS_MODEL、HARNESS_BASE_URL、HARNESS_API_KEY、HARNESS_MAX_TOKENS、HARNESS_MAX_STEPS、HARNESS_MAX_CONTEXT_CHARS、HARNESS_MODEL_TIMEOUT_MS、HARNESS_MODEL_RETRIES、HARNESS_CONFIG。

OpenCode 适配按工作区和讨论标识生成稳定的 x-opencode-session，并声明自身 user-agent。依据：https://opencode.ai/v2/docs/console/go/#where-can-i-use-it 。该服务真实返回过缺失会话头的 HTTP 400，不把它混同于余额或授权失败。

本机配置位于被忽略的 .local/harness.config.yml，可用 HARNESS_CONFIG 指定其他文件。skillRoots 配置技能源；instructionFiles 配置显式指令文件；resourceRoots 配置只读外部知识目录。当前本机配置连接用户指定的 skill-hub/data/learnning、learning 与 my-create-skill.md，不复制资料库。配置路径属于本机设置，不提交个人路径副本。

技能只先披露名称与触发描述，通过 read_skill 按需读取正文和包内引用；解析错误进入诊断。引用用真实路径限制在包内。配置的外部知识由独立只读工具访问；项目文件写工具仍限制在项目内。

## 仍需补足

当前尚无 OS 沙箱、完整多 provider 协议、持久后台作业、子代理调度、目标续跑、检查点文件回滚、成本预算和发布更新体系。不能以此文档或当前测试覆盖代替这些清单条目的完成。

## 上下文压缩与扩展

每次运行构建系统上下文时加入工作目录、操作系统、UTC 日期和宿主时区；日期不在每轮工具调用后刷新。显式指令文件和项目 AGENTS.md 按真实路径去重，避免重复配置造成重复注入。外部资料支持有界只读全文检索，细节见 [外部知识检索](resources.md)。

HARNESS_MAX_CONTEXT_CHARS 限制估算字符预算（不是精确 token 计数）。接近预算时，单独向模型请求较早内容的事实摘要，保留系统指令和最近完整调用组；摘要只进入当前模型上下文，不覆盖原始 transcript。摘要失败或保留内容仍超预算时明确停止，不默默丢弃最近工具结果。

mcpServers 配置 name、绝对 command、args 和可选 envVars（明确允许继承的环境变量名称）。使用官方 @modelcontextprotocol/sdk 1.x 的 stdio transport；按运行握手、发现并映射工具。工具名具有服务命名空间与原名摘要；原始 inputSchema 继续由内核 Ajv 校验；所有调用均要求单次批准。目录和消息有数量/大小预算，调用可取消、可超时。仅提供文字工具结果；非文字块明确说明省略。不宣称已有远程 OAuth、完整 MCP 资源/提示协议或服务器图形管理。

ask_user 是内核内置工具：生成真实 input request，等待用户逐字段回答，回答交回模型作为工具结果。缺失回答与迟到响应不能伪造为用户确认。

同一存储目录由 proper-lockfile 单实例持有。项目文件写操作通过进程内路径锁串行检查 expected 版本；不把这一机制表述为针对外部进程的文件系统事务。内核存储、锁和本机配置被文件工具隔离，terminal/MCP 的显式授权仍属于宿主权限执行。

## 复用来源

- 本项目原 HTTP 传输与项目读搜/Git 逻辑：按文件搬运和直接复用，来源注释保留。
- Ajv：MIT，JSON Schema 校验；yaml：ISC，解析技能和本机配置；proper-lockfile：MIT，持久目录所有权。
- @modelcontextprotocol/sdk：MIT，使用依赖中的官方实现，不复制协议实现；适配依据官方 TypeScript SDK 的 client/stdio 与 Client 类型声明。

模型请求在尚未收到有效响应时，可按 HARNESS_MODEL_RETRIES 有界重试网络失败与 HTTP 429/502/503/504，遵守有上限的 Retry-After 并允许取消；已经开始读取的流不自动重试，工具执行不会被这个请求重试器重新调用。受控 HTTP 错误进入用户可见错误，服务任意响应正文不写入错误记录。


运行调度通过 HARNESS_CONCURRENCY、HARNESS_QUEUE_LIMIT、HARNESS_RUN_TIMEOUT_MS 配置并发、排队容量和时限。文件修改细节见 [files.md](files.md)，运行中补充指令见 [steering.md](steering.md)。
