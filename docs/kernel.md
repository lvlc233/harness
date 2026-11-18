# 自建执行内核

`runStorageLimits` 可在 YAML/profile 中配置 `maxRecordBytes` 与 `maxTotalBytes`，单位为字节，仅计算运行记录 JSON。默认不设置配额。配额限制后续记录发布，超过时停止执行并保留已保存记录；不会自动删除旧运行、工具结果或文件检查点。降低配额会保留已有历史。目录字节数在启动时读取，运行期间按成功写入与删除更新。`maxRecordBytes` 同时在读取单条记录前检查大小，超限记录作为存储问题报告；`maxTotalBytes` 是写入配额，启动仍会读取总量已超过该值的既有记录，不构成内存上限。

损坏的单条运行记录保留原文件并在服务 `/api/harness/status` 的 `storageIssues` 中报告，健康记录继续加载。能确定归属时，对应会话暂停续接，避免跳过可能已发生的操作；无法确定归属时，既有会话的续接暂停直到修复记录并重启。新会话可继续使用。会话索引与事务日志损坏仍要求先修复，保留其归档和提交事实。历史仍使用完整 JSON，并在启动时加载；配额暂不提供分页加载或自动保留期限。

关联清单：ORC-01、MDL-02/03、TOL-01/02、PER-01、SES-02/03、ENT-08。这里记录实现协议与限制，根清单的完整验收口径仍是最终依据。

## 执行归属

`npm start` 启动 `scripts/serve-native.ts`。模型调用、工具循环、参数校验、审批等待与工具执行均由 `scripts/kernel/` 实现。本仓库不调用 DSH SDK 或可执行文件，也不提供旧 DSH 兼容启动入口。

HTTP 传输保留本机 Host/Origin 检查和生产静态资源服务；运行管理只依赖运行契约。

## 模型与工具

HARNESS_MODE=plan（或 YAML/profile 的 mode: plan）启用内核计划模式，仅允许内置只读项目/资料/技能/输出工具、问题回答和计划更新；写入、编辑、终端、网页与未知工具直接 permission_denied，不能通过审批放开。此模式不启动 MCP 子进程。execute 为默认模式；切换需重启服务，计划本身保存到 transcript，不代表已完成实施。

web_fetch 为审批工具，接受无内嵌凭据的 HTTP(S) URL，读取原始文本/JSON/XML。请求限 30 秒，响应采集限 1 MiB，超限明确 truncated；不跟随重定向、不执行 JavaScript、不模拟浏览器登录。HTTP 状态随结果返回。网页正文为不可信数据，长结果沿用输出保留协议。使用宿主公共网络，拒绝本机、内网、链路本地等非公共地址，并在建立连接时校验 DNS 解析结果；可通过 toolPolicy 禁用或要求默认审批。

工具活动含 callId、toolName；完成或失败活动附 durationMs，失败附 errorCode。耗时使用单调时钟，覆盖参数校验、审批等待、执行及输出处理，不能当作纯执行耗时。字段随事件保存和导出。取消导致未返回的调用仍需结合运行终态判断，不伪造完成活动。尚无跨进程 trace/span 导出。

每个普通模型请求产生 Model step 活动，开始、响应收到或失败共享 spanId 与耗时；该响应发出的工具活动附独立 spanId 和 parentSpanId。模型活动的 done 只代表请求已返回，不代表任务验收通过。记录仍在本地事件协议中，未接 OTel 收集器，也尚未覆盖压缩请求和后台进程内部跨度。

HARNESS_TOOL_TIMEOUT_MS 可配置每次工具执行的时限（1–86400000 毫秒），审批等待不计入。到期向工具传递取消，等待其清理结束后将 tool_timeout 交回模型，不自动重试。未配置时沿用工具自身和运行总时限。该机制依赖工具响应 AbortSignal，不把异步调用留在后台后就声称取消完成；不支持协作取消的外部实现仍可能拖延返回。ask_user 也属于工具执行，配置该上限会限制其回答等待时间。

toolPolicy 可在本机 YAML 中按完整工具名配置 ask 或 deny。deny 返回 permission_denied，不进入审批或执行；ask 可将原本无需审批的工具提升为单次审批。未配置时保留工具默认策略，不提供绕过 terminal/MCP 必须审批的 allow。规则按内核工具名精确匹配，包含 MCP 映射名；可用 * 设置默认策略，精确名称优先。审批说明和拒绝结果记录匹配名称及策略。当前尚无参数条件、名称模式或配置来源分层。

对仍活跃的普通主运行，客户端可以发送 `PATCH /api/harness/runs/:id`，请求体为 `{"permission":"ask"}`，支持 `ask`、`workspace`、`full`。服务保存运行权限后返回 `{id, permission}`，后续工具调用按更新后的权限判断。已发出的审批仍需单独响应，计划模式、服务端工具策略及工具自身的强制审批继续生效。读取运行记录可获取当前权限。

本机 YAML 可配置 outputSchema（JSON Schema 对象），启动时编译校验。内核提示最终答案必须为对应 JSON，完成前验证解析与 schema；失败记录原始响应并将运行标为失败，不伪造符合格式的答案。中间工具调用不受最终答案 schema 限制。当前是内核结果校验，未依赖供应商原生 constrained decoding，也不自动重试修正。

每轮向兼容 Chat Completions 服务提交原始消息与工具 schema。SSE 文本即时发布，工具参数按索引组装；流未完整结束或达到模型输出上限时不能视为成功。工具结果必须返回模型，模型结束后运行管理才在清理完成后发布最终 done。

工具参数由 Ajv 校验，失败不进入审批或执行。read/list/search 限项目目录；write/edit 以真实路径检查边界，覆盖已有文件必须匹配 expected 内容；edit 要求唯一锚点。ask 档文件修改需要单次审批，workspace/full 档允许项目内文件修改。terminal 始终单次审批，限制时间和输出；默认以宿主用户身份执行，过滤继承的环境变量。路径检查不能替代操作系统沙箱对恶意并发文件系统变更的隔离。

在 YAML 设置 `terminalSandboxImage: alpine:3.20`，或设置环境变量 `HARNESS_TERMINAL_SANDBOX_IMAGE`，可让前台 terminal 和后台 terminal job 一律使用 Docker。要求 Windows Docker Desktop 的本机 Linux 引擎或 Linux 的本机 Docker socket，以及已安装、带 `/bin/sh` 的可信 Linux 镜像。启动服务不拉取镜像。项目目录映射为可写的 `/workspace`，容器根文件系统只读，临时文件写入 `/tmp`，禁用网络，宿主环境变量不传入容器。项目目录须与 Harness 运行存储及配置分开；该目录里已有的其他文件仍可被容器读取。取消或超时会强制移除容器，Docker 不可用时工具报错。此设置只覆盖终端执行，原生文件工具和 MCP 仍在容器之外。

每个终端容器默认最多使用 2 个 CPU、1024 MiB 内存和 128 个进程，禁用交换空间。可在 YAML 中按需覆盖，例如 `terminalSandboxLimits: { cpus: 1.5, memoryMiB: 768, pids: 64 }`，省略项沿用默认值。CPU 范围为 0.1–64，内存与进程上限分别为 64–65536 MiB 和 16–4096，后两项须为整数。

启用 Docker 终端隔离后，服务启动时会在持有存储锁后清理同一存储目录上次遗留的沙箱容器。其他实例的容器不受影响，旧命令不会重放。Docker 暂时不可用时，服务仍可启动。每次终端调用会先重试清理，成功后才启动命令。升级前未标记归属的旧容器不会被自动清理。

非法工具调用以 JSON `error` 返回模型，包含 `code` 和 `message`。未知工具与非法参数附带当前 `availableTools` 名称，分别使用 `unknown_tool`、`invalid_arguments`；审批拒绝使用 `permission_denied`。错误作为原调用的工具结果落盘，继续模型循环；不会因未知名称或参数错误进入审批或执行。工具执行错误和审批内部失败分别标为 `tool_execution_failed`、`approval_failed`。

错误消息在序列化前限制长度，超长消息标记 `messageTruncated`；工具名称列表按序列化字符预算限制，`omittedTools` 表示未列出的数量。错误 JSON 不再进入纯文本尾部截断，保持可解析。

审批决定先由运行管理落盘，再交付内核。空审批、错误回答和重复响应不能释放执行。取消清理等待的审批，迟到响应失效。

## 原始记录与恢复

审批/输入请求的恢复校验与当前响应协议保持一致：resolved 审批必须有明确 allow-once/deny；resolved 输入必须带回答、包含必填非空字段，回答键必须属于声明字段。无效归档拒绝导入或恢复，不补造历史用户决定。

项目目录绑定先串行合并最新映射，通过同一 atomicFileWrite 写盘成功后才发布到内存；写盘失败保留原绑定。HTTP 层对同项目的绑定、创建、续接、分叉和重试使用共享互斥，避免目录检查与运行入队之间发生切换。该保证限本服务进程，不代表外部程序修改项目文件是事务操作。

新运行 metadata 记录 harnessVersion、provider、nodeVersion、platform，并在 Git 可用时记录创建时 gitHead；Git 探测限 2 秒，缺失时省略，不伪造提交号。权限、cwd 和 model 继续在运行主字段。导入保留来源 metadata，续接或分叉创建新运行时记录当前环境。不含凭据或供应商请求头。

原生运行还保存 executionPolicy 快照，包含 execute/plan 模式、terminalBackend（host 或 docker）、osSandbox:false、工具 ask/deny 规则和 profile 名称。新运行采用当前服务策略。原运行使用 Docker 终端时，只有继续启用 Docker 终端的服务才能续接、分叉、重试或手动压缩。此约束也适用于导入记录。旧记录缺少 terminalBackend 时沿用原行为。

内核把当前 host mode 写入每轮系统上下文，明确它覆盖历史会话中的旧模式提示。显式批准后的 execute 续接不会只留下先前的 plan 用户提示；实际工具门控仍以当前运行选项为准，不依赖模型是否遵从文本。

运行记录带 schemaVersion: 1。既有无版本记录按旧版兼容读取，校验后补版本并通过原子持久化升级；未知版本拒绝载入，不按当前字段静默解释。导入执行同一版本校验，新建与分叉记录也写版本。当前未知版本尚无只读查看器。

运行文件保存 UI 事件及原始模型 transcript。初始上下文、模型消息和工具结果分别触发检查点；模型工具调用先落盘后执行。副作用完成与结果检查点之间仍有崩溃窗口，所以续接中缺失结果的调用标记为 outcome unknown，不能自动重放。

resume 创建新运行，保留 resumedFrom 与原 transcript；新增用户指令后继续推理，不再次执行历史调用。原运行必须结束且有原始上下文；工作区绑定目录已改变时拒绝续接。服务重启仅将活跃记录标 interrupted，不自动继续。

续接时重新构建当前系统指令、环境和技能索引，替换新运行上下文中的历史 system 消息；历史用户、模型和工具消息保留。原运行文件保留原始 system，不因后续规则更新而改写。导入归档的 system 也不能覆盖当前宿主配置。

## 接入配置

YAML 可配置 model、baseUrl 和 profiles 映射。HARNESS_PROFILE 选择命名配置，按顶层字段覆盖基础配置；数组与 toolPolicy 整体替换，不隐式深合并。HARNESS_MODEL/HARNESS_BASE_URL 优先于 profile。诊断显示所选名称；未知 profile 或不存在的显式配置失败。profile 不承载密钥，也尚未包括沙箱、审批档位和全部运行限制；更换 profile 需重启服务。

基础配置与 profile 均支持 maxSteps、maxTokens、maxTotalTokens、maxConcurrentRuns、maxQueuedRuns、toolTimeoutMs；使用对应环境变量时覆盖配置值。YAML 中这些字段必须是范围内整数，不接受字符串或零值绕过校验。 启用 token 预算时，生成与压缩请求的输出上限取配置上限和剩余 token 预算中的较小值。低于 Responses 协议要求的 16 个输出 token 时，Harness 在发请求前报错。输入 token 仍可能使该请求超出预算，Harness 收到服务实际用量后会再次检查。

默认模型服务沿用项目已有 OpenCode Go，使用 OPENCODE_API_KEY / OPENCODE_GO_API_KEY 或该服务现有本机凭据。自定义 HARNESS_BASE_URL 时不会自动向其他地址发送 OpenCode 凭据；可显式配置 HARNESS_API_KEY。密钥不进入 UI 或运行文件。

通过 YAML 的 `modelProtocol: anthropic-messages` 或环境变量 `HARNESS_MODEL_PROTOCOL=anthropic-messages` 选择 Anthropic Messages，并明确设置 `model` 或 `HARNESS_MODEL`。默认地址为 `https://api.anthropic.com/v1`，仅该默认地址会读取 `ANTHROPIC_API_KEY`。指定 `https://opencode.ai/inference/go/anthropic/v1` 可复用现有 Go 凭据，并使用 Go 的 Bearer 认证和会话路由头。其他自定义地址使用显式配置的 `HARNESS_API_KEY`。省略协议时使用 `chat-completions`。

Messages 适配将工具调用和结果映射为原生内容块，保留工具 schema 与调用 ID。流式工具调用在完整结束后交给内核。模型报告的缓存读写 token 纳入输入总数。协议测试覆盖本地 HTTP 上的调用往返、断流与取消。当前适配处理文本与客户端工具，跨协议续接时历史工具参数必须能解析为 JSON 对象。参见 [Messages 流式协议](https://platform.claude.com/docs/en/build-with-claude/streaming)。

Go 模型与路由见 [OpenCode Go 文档](https://opencode.ai/v2/docs/console/go/)。

使用 `modelProtocol: responses` 或 `HARNESS_MODEL_PROTOCOL=responses`，并显式指定模型。默认使用 OpenCode Go Responses，复用该服务的现有凭据。自定义地址通过 `HARNESS_BASE_URL` 和 `HARNESS_API_KEY` 配置。适配发送本地保存的消息和调用结果，设置 `store: false`，从完成事件提取工具调用和 usage。当前转译保留文本和函数调用，不保留供应商推理项。

对支持严格结构化输出的端点，可在 YAML 中设置 `nativeOutputSchema: true`。有 schema 的运行会通过 Chat Completions 的 `response_format` 或 Responses 的 `text.format` 发送 `json_schema`，最终回复仍经本地校验。供应商拒绝 schema 时运行失败。兼容端点默认采用提示词加本地校验。压缩请求不发送回复 schema。

通过 YAML 的 `compactionModel` 或环境变量 `HARNESS_COMPACTION_MODEL` 为自动和手动压缩指定同一端点上的摘要模型。可通过 YAML/profile 的 `compactionMaxTokens` 或环境变量 `HARNESS_COMPACTION_MAX_TOKENS` 独立设置每批摘要的输出上限，范围 1 至 131072，省略时沿用 `maxTokens`。Responses 摘要要求至少 16 个输出 token。YAML/profile 的 `compactionMaxContextChars` 或环境变量 `HARNESS_COMPACTION_MAX_CONTEXT_CHARS` 单独控制每次摘要请求的序列化输入字符预算，包含摘要指令及转义后的历史，范围 1000 至 32000000。省略时沿用 `maxContextChars`，再省略则采用 512000；普通生成的上下文预算仍由 `maxContextChars` 控制。摘要请求与普通推理共享并发和限流配置。用量和费用归入实际执行的模型，且计入运行预算。启用费用上限时，需要在 `modelPrices` 提供摘要模型的价格才能执行压缩。

可在团队 YAML 配置中用 `modelAliases` 为模型 ID 定义别名，例如 `modelAliases: { fast: model-a, smart: model-b }`。主模型、委派和压缩均接受别名，包括对应的环境变量。每个别名直接指向一个模型 ID，价格表使用实际 ID。选中的 profile 若定义 `modelAliases`，会替换基础映射。

如需让只读子运行使用独立供应商，配置 `delegationModel` 及 `delegationProvider: { modelProtocol: anthropic-messages, baseUrl: 'https://api.anthropic.com/v1', apiKeyEnv: ANTHROPIC_API_KEY }`。子运行从指定环境变量读取凭据，未设置 `apiKeyEnv` 时无认证，适用于允许匿名访问的本机服务。主运行沿用顶层供应商配置。显式配置的 `compactionModel` 仍使用顶层供应商，省略时随当前运行的路由。运行记录中的 `metadata.provider` 记录所选协议，`delegatedFrom` 标识子运行。并发槽和请求速率规则由两条路由共享，提供方返回的限额按路由和模型分别记录。

主运行使用 Chat Completions、Anthropic Messages 或 Responses 时，可配置 `fallbackProvider: { baseUrl: 'https://backup.example/v1', apiKeyEnv: HARNESS_BACKUP_KEY }`。默认两端沿用主路由协议。显式设置 `fallbackProvider.modelProtocol` 可使用另一套协议，切换和费用事件会记录实际协议与模型。如果备用端使用 Anthropic Messages 且当前请求需要推理强度或供应商原生输出 schema，Harness 会保留主端失败，不会向备用端发送请求。内核的本地输出校验仍照常执行。可通过 `fallbackProvider.model` 指定备用模型 ID 或别名，省略时沿用主模型。配置者应选择支持同一请求能力的备用模型，包括所需的工具、结构化输出和推理设置。已声明为纯文本的备用模型仅用于纯文本主运行。备用端可用 `tokenPrice` 覆盖费率（单位与 `modelPrices` 一致）。使用不同模型时，省略覆盖则按备用模型的 ID 在 `modelPrices` 中取价，费用受限的运行会跳过未定价的备用模型。使用相同模型时，省略覆盖则沿用主路由的模型费率。由备用端返回的响应按备用费率记账，费用事件标记 `route: fallback`，显式设置备用模型时也标记实际模型 ID；原运行仍保留主模型用于续接。主端重试耗尽后，若连接在收到响应头前失败或超时，或者返回 HTTP 429、500、502、503 或 504，单次尝试备用端。账户额度、认证错误、调用取消和成功响应后的流中断仍按原有失败行为处理。备用凭据独立，省略 `apiKeyEnv` 时使用匿名请求。备用请求与主端共享准入配额，运行事件会记录切换。只读委派和上下文压缩沿用各自路由。

可配置命名主路由，让同一个服务为不同的新运行使用各自的协议、模型、端点和凭据。示例：

```yaml
primaryRoutes:
  team-review:
    model: example-model
    modelProtocol: anthropic-messages
    baseUrl: https://api.anthropic.com/v1
    apiKeyEnv: ANTHROPIC_API_KEY
    tokenPrice: { input: 1, output: 5 }
    maxConcurrentModelRequests: 2

命名主路由可配置 `denyTools: [terminal, start_job]`，按工具的准确名称追加拒绝规则。全局工具规则仍然生效，这个列表只能收紧权限。运行记录保存创建时的有效工具规则，继续运行时使用服务当前配置。此列表只约束该主运行，委派的子运行沿用相应角色和全局规则。

命名主路由可使用 `mcpServers: [server-name]` 选择要连接的可选 MCP 服务。省略时沿用顶层列表，空列表时跳过所有可选服务。顶层标记为 `required: true` 的服务仍会连接，已禁用的服务保持禁用。名单按服务名匹配，未知名称和重复名称会被拒绝。
    fallbackProvider: { baseUrl: https://backup.example/v1, apiKeyEnv: TEAM_REVIEW_BACKUP_KEY, cooldownMs: 30000 }
```

使用 `harness run "检查项目" --route team-review`，或在 `POST /runs` 中指定 `primaryRoute`。路由采用声明的模型，运行记录保存路由名和实际模型协议。费率沿用 `modelPrices`，可用路由内的 `tokenPrice` 覆盖。续接、分叉、重试和上下文压缩沿用原路由，要求服务当前配置的名称、模型和协议与原记录一致。管理员可保留这三个字段并更新部署端点或凭据。导入的命名路由记录只供查看。命名主路由可在该路由内单独配置 `fallbackProvider`，备用端默认沿用该路由的协议，也可显式指定协议，模型与费率的选择规则同上，冷却与限额按路由分别记录。省略时不切换备用端，也不继承服务默认备用端点。命名主路由使用声明的模型。每次运行可指定输出 schema，由内核本地校验。Chat Completions 和 Responses 路由还接受推理强度，Anthropic Messages 路由会在模型请求前拒绝该选项。默认不开放委派。若在路由内配置 `delegationRoles: [reviewer]`，父运行只能显式委派给列出的只读角色。列表须引用已配置的角色，且费用受限时仅开放已定价的角色。空列表与省略等效。


命名主路由可用 `timeoutMs` 设置每次模型请求尝试的超时，范围 1000 至 1800000 毫秒，省略时沿用全局值。该超时适用于该路由主端、备用端和摘要请求，运行取消仍会立即中止等待。命名主路由可用 `maxTokens` 独立设置输出上限，范围 1 至 131072，省略时沿用全局值。该上限作用于主端、同一路由的备用端和摘要请求，显式 `compactionMaxTokens` 优先于路由上限。剩余运行预算可进一步降低输出上限。Responses 在发请求前检查至少 16 个输出 token 的要求。命名主路由可单独配置 `maxConcurrentModelRequests`（1 至 32）。生成与压缩先获得路由槽位，再受服务级并发上限约束；同一次生成的重试与备用请求共享这一槽位。省略时只应用服务级上限。`harness status` 的 `modelAdmission.primaryRouteConcurrency` 显示设有限额的路由及其使用和等待情况。

可在 `fallbackProvider` 中设置 `cooldownMs`（1 至 300000 毫秒）。触发切换后，同一模型的后续主运行请求在这段时间内直接尝试备用端，期满恢复主端优先。冷却只保存在当前服务中，省略设置时每次生成仍先尝试主端。

可用 `delegationRoles` 命名只读子 Agent，例如 `delegationRoles: { reviewer: { description: '审查改动', instructions: '优先检查回归', model: fast } }`。模型接受已配置的别名。角色可添加 `provider: { modelProtocol: anthropic-messages, baseUrl: https://api.anthropic.com/v1, apiKeyEnv: ANTHROPIC_API_KEY }`，凭据从指定环境变量独立读取。未指定时沿用服务的委派路由，若也未配置委派路由，则使用主供应商。显式角色路由的供应商限额按角色和模型分别报告。父运行从工具参数中的候选角色选择，角色指令进入子运行的系统上下文，子运行记录以 `delegationRole` 保存角色名。省略角色则沿用默认委派行为。角色可配置 `tokenPrice: { input: 1, output: 2 }`，格式和单位与 `modelPrices` 相同，未设置时按实际模型 ID 查找。启用费用上限时，只向父运行提供有价格的角色。如果默认委派未配置价格，则必须明确选择一个有价格的角色。

角色可通过 `allowTools: [list, search]` 限定可调用的工具。可选工具为 `read`、`list`、`search`、`glob`、`stat` 、`read_output` 和 `search_output`。省略时提供全部七项，空列表表示不给该角色提供项目工具。

在 YAML 的 `textOnlyModels` 中列出不支持工具调用的实际模型 ID。切换到这些模型时，Harness 在活动记录中显示文本模式，省略工具声明，并把历史工具消息转为供模型阅读的文本。原 transcript 保留工具调用与结果，之后切回支持工具的模型仍可读取原始记录。

本机模型服务启动后，可在 YAML 用 `localModelBackend: ollama` 或 `localModelBackend: llama.cpp` 选择 Chat Completions 预设，并用 `model` 指定服务上的模型 ID。默认地址分别为 `http://127.0.0.1:11434/v1` 和 `http://127.0.0.1:8080/v1`，可通过 `baseUrl` 覆盖。预设的请求超时为 10 分钟，可用 `HARNESS_MODEL_TIMEOUT_MS` 覆盖；`HARNESS_LOCAL_MODEL_BACKEND` 可覆盖 YAML 预设。

配置好本机端点后，设置 `LIVE_NATIVE=text` 并运行 `node --import tsx scripts/verify-native-live.ts`。验证器在隔离项目中发起文本请求，检查运行完成、回复非空、记录已落盘且无工具调用。

Chat Completions 和 Responses 可通过 YAML 的 `reasoningEffort` 或环境变量 `HARNESS_REASONING_EFFORT` 设置推理档位，环境变量优先。接受 `none`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`。该配置作用于服务的普通、压缩和委派模型请求，省略时由供应商决定默认值。模型可支持其中的部分档位。

环境变量：NONLINEAR_WORKSPACE、HARNESS_STORAGE、PORT、HARNESS_MODEL、HARNESS_BASE_URL、HARNESS_API_KEY、HARNESS_MAX_TOKENS、HARNESS_MAX_STEPS、HARNESS_MAX_CONTEXT_CHARS、HARNESS_MODEL_TIMEOUT_MS、HARNESS_MODEL_RETRIES、HARNESS_CONFIG。

`modelPrices` 是按模型 ID 索引的价目表。每个价格对象包含 `input` 和 `output`，也可设置 `cacheRead` 与 `cacheWrite`，单位均为美元／百万 token。省略缓存单价时使用输入单价。设置缓存单价后，供应商须报告相应缓存数量才能计价。运行活动保存每次模型或摘要响应的计算费用，`harness usage <run-id>` 汇总当前记录的 `cost`，继承的 transcript 不参与费用汇总。未能计价的响应单列。

`maxCostUsd` 或 `HARNESS_MAX_COST_USD` 配置每次运行的费用阈值，要求配置当前模型单价。收到响应后若达到阈值或用量不足以计价，内核停止后续调用和工具执行。单次请求可能越过阈值，实际账单以供应商为准。

`harness stats [--workspace id]` 调用 `GET /api/harness/stats`，按 UTC 日期、供应商协议和模型、项目和会话分别汇总 token 与美元费用。统计读取本次运行产生的活动事件，估算和供应商报告单列，续接继承的消息不会重复计入。新导入记录保存来源标识并跳过聚合。旧归档没有来源标识，无法可靠区分导入副本。

终端 `/compact` 和 `harness compact <run-id>` 对已结束的记录发起一次摘要运行。通过 `compactKeepTurns` 或 `HARNESS_COMPACT_KEEP_TURNS` 设置保留轮数，默认 2，范围 1 至 32。需要有更早的用户轮次且没有待续接的补充指令。原运行保留，摘要运行也保存完整 transcript 并附上摘要。续接时，模型读取摘要、保留的完整轮次和当前系统规则。自动压缩优先保留配置的近期轮次和当前请求。普通轮次不足时，可以缩小保留范围，让更早的完整轮次进入摘要，当前请求和新送达的补充指令仍完整保留。由补充指令形成压缩边界时，较早的目标也可进入摘要。压缩前后尺寸和 token 粗估写入 `Compaction context size` 活动。

模型请求在收到成功响应前遇到连接错误、HTTP 429 或 5xx 时，可按 `HARNESS_MODEL_RETRIES` 重试。退避采用带抖动的指数延迟，有效的 `Retry-After` 优先，最多等待 30 秒。普通模型步骤在运行活动里记录下一次尝试的序号、等待时间及原因。取消会中断等待，已开始读取的响应流不会自动重试；工具执行不会被这个请求重试器重新调用。受控 HTTP 错误进入用户可见错误，服务响应正文不写入错误记录。

`maxConcurrentModelRequests` 或 `HARNESS_MODEL_CONCURRENCY` 控制每个服务的模型请求并发，默认 3，范围 1 至 32。普通模型步骤、摘要和子代理请求共用 FIFO 队列。取消排队不会发出网络请求；占用的槽在请求及重试处理结束后释放。

`modelRequestsPerMinute` 或 `HARNESS_MODEL_REQUESTS_PER_MINUTE` 可限制当前服务发往模型端点的每分钟请求次数。每次 HTTP 尝试都占用额度，包含重试。窗口在进程内维护，等待可取消。

工作目录优先读取 HARNESS_WORKSPACE，未配置时兼容 NONLINEAR_WORKSPACE，再回退到 Harness 仓库目录。

OpenCode 适配发送稳定的会话头；缺失时该服务返回 HTTP 400，不混同于余额或授权失败。依据：https://opencode.ai/v2/docs/console/go/#where-can-i-use-it 。

本机配置位于被忽略的 .local/harness.config.yml，可用 HARNESS_CONFIG 指定其他文件。skillRoots 配置技能源；instructionFiles 配置显式指令文件；resourceRoots 配置只读外部知识目录。配置路径属于本机设置，不提交个人路径副本。

技能只先披露名称与触发描述，通过 read_skill 按需读取正文和包内引用；解析错误进入诊断。引用用真实路径限制在包内。配置的外部知识由独立只读工具访问；项目文件写工具仍限制在项目内。

## 用量与预算

HARNESS_MAX_TOTAL_TOKENS 可限制一次新运行中普通模型步骤与自动压缩的累计 reported totalTokens。达到上限后停止，后续工具不执行。配置上限而服务未返回有效 usage 时明确失败。压缩用量记录为 Compaction token usage 活动。该机制在响应后检查，无法撤回当前请求已经消耗的 token；不含历史运行或货币成本，尚不能作为账户费用硬限额。

Chat Completions 请求携带 stream_options.include_usage，读取 JSON 响应或流末尾独立 usage 帧中的 prompt_tokens、completion_tokens、total_tokens。有效非负整数记录为 assistant 消息的 usage，并发布 Model token usage 活动事件；原始记录、续接和导出保留该字段，发回模型时排除。缺失或非法值不伪造为零。

## 上下文压缩与扩展

HARNESS_CAPTURE_MODEL_INPUT=1 可选保存每次普通模型步骤的压缩后消息及工具声明。Model input snapshot 活动给出步骤和输出 ID，使用 output CLI 或 read_output 分页回查。消息按当前 Chat Completions 适配器字段投影，不含内部 usage/instructionId、HTTP 请求头或密钥；不记录供应商额外采样参数、压缩请求或响应字节。默认关闭，开启后会增加持久存储量，内容仍含原始用户和工具数据。

每次模型步骤前重新构建系统上下文，读取当前项目指令并加入工作目录、操作系统、UTC 日期和宿主时区。刷新后的系统消息先写入当前运行检查点，再提交模型。当前运行 transcript 的 system 反映最新版本；每次系统正文变化时，通过输出存储保留完整快照并发布 System context snapshot 活动，含首次使用的步骤、outputId 与字符数。不变的正文沿用最近快照。快照只含系统消息，不含工具 schema 或压缩后的完整请求；JSON 归档不内嵌这些独立文件。显式指令文件和项目 AGENTS.md 按真实路径去重，避免重复配置造成重复注入。外部资料支持有界只读全文检索，细节见 [外部知识检索](resources.md)。

项目指令从最近含 .git 文件或目录的祖先开始，沿路径加载到工作目录；同目录存在 AGENTS.override.md 时替代 AGENTS.md。显式配置文件在前，仓库内规则由远及近，提示中明确近者优先。找不到仓库标记时只自动读取工作目录，避免引入无关父目录规则。单文件仍限 128 KiB，真实路径去重；尚未覆盖运行中访问其他子目录时的按需规则注入。

指令正文总量限 256 KiB（UTF-8 字节），超过时报告触发上限的文件并停止上下文构建，不截断或静默遗漏规则。读取后再次核对正文大小，避免仅依赖读取前的文件大小检查。

HARNESS_MAX_CONTEXT_CHARS 限制估算字符预算（不是精确 token 计数）。接近预算时，单独向模型请求较早内容的事实摘要，保留系统指令和最近完整调用组。成功的自动和手动压缩都会保存摘要及保留边界，原始 transcript 仍可审计。再次手动压缩时，只将最新有效摘要和新增可压缩内容发送给模型；若没有新增可压缩内容，则直接完成，不发起模型请求或写入新摘要。摘要请求也受该字符预算限制。较长的历史按顺序分批，每批带上前一批的摘要。启用 token 预算时，每批先预留估算的输入 token，再设置输出上限；预算不足会在发送前停止。输入估算并非精确计数，仍须用实际响应检查累计用量。每个响应的用量和费用计入运行预算。单条历史工具结果过长时，按原顺序分段并保留工具调用 ID。其他单条历史、分段元数据或上一批摘要占用过多空间时，明确停止；未完成的摘要不会写入运行记录。没有完整历史轮次可压缩时，如果当前模型可以使用 read_output，Harness 会从较早的工具结果开始用可回读的输出 ID 缩减模型上下文，并保留原始记录和工具调用顺序。摘要失败或保留内容仍超预算时明确停止。

mcpServers 支持 stdio、Streamable HTTP 和旧版 SSE。stdio 配置绝对 command、args 和可选 envVars。远程配置使用 `transport: http|sse`、`url` 和可选 `bearerEnv`。远程连接要求 HTTPS，回环地址允许 HTTP。请求拒绝重定向。凭据从指定环境变量读取。工具发现和调用复用 SDK，映射后的工具均要求单次批准，输入由内核校验。服务器可配置 `resources: true` 和 `prompts: true`，启用相应内容的分页列出和读取。启用资源后，`mcp_<name>_list_resource_templates` 可分页列出 URI 模板，填入模板参数后，将具体 URI 交给同一服务器的 `mcp_<name>_read_resource`。返回的文本作为工具数据，二进制块仅标记省略。OAuth 未接入。

工具成功返回 `structuredContent` 时，内核收到 JSON 对象，保留该字段，并在有文本或二进制省略标记时附加 `text`。仅有文本的返回沿用原格式。两种结果均作为工具数据处理，沿用工具输出的截断和保留规则。

ask_user 是内核内置工具：生成真实 input request，等待用户逐字段回答，回答交回模型作为工具结果。缺失回答与迟到响应不能伪造为用户确认。

同一存储目录由 proper-lockfile 单实例持有。项目文件写操作通过进程内路径锁串行检查 expected 版本；不把这一机制表述为针对外部进程的文件系统事务。内核存储、锁和本机配置被文件工具隔离。MCP 始终在终端容器之外，未配置 Docker 时 terminal 也以宿主权限执行。

运行调度通过 `HARNESS_CONCURRENCY` 和 `HARNESS_QUEUE_LIMIT` 配置并发与排队容量。普通主运行默认没有整轮时限，委派和目标轮次默认各有 30 分钟时限。可通过 YAML 或 profile 的 `runTimeoutMs` 为所有运行设置整轮时限（1000 至 86400000 毫秒），环境变量 `HARNESS_RUN_TIMEOUT_MS` 优先。整轮时限从取得执行槽开始计时，包含审批与输入等待。模型请求和工具继续使用各自的时限。文件修改细节见 [files.md](files.md)，运行中补充指令见 [steering.md](steering.md)。

## 复用来源

- 本项目原 HTTP 传输与项目读搜/Git 逻辑：按文件搬运和直接复用，来源注释保留。
- Ajv：MIT，JSON Schema 校验；yaml：ISC，解析技能和本机配置；proper-lockfile：MIT，持久目录所有权。
- @modelcontextprotocol/sdk：MIT，使用依赖中的官方实现，不复制协议实现；适配依据官方 TypeScript SDK 的 client/stdio 与 Client 类型声明。

## 持久目标

`harness goal-create --workspace <id> --prompt <目标> [--max-rounds n]` 在服务端保存目标。使用 `harness goal <id>` 查看状态、revision 和关联运行。以 `harness goal-next <id> --revision n --round n --prompt <本轮指令>` 明确提交一轮。重复轮次与过时 revision 会被拒绝。目标轮次沿用原项目目录和会话 ID，工具使用 ask 权限。

`harness goal-status <id> --revision n --state paused|active|complete|blocked` 修改状态。暂停会取消尚在运行的一轮。标记完成或阻塞要求 `--evidence <依据>`。状态会持久化，服务重启后可查询。

创建目标时可指定 `--completion-file <项目相对路径> --sha256 <摘要>`，再用 `goal-next --automatic yes` 启动自动续跑。每轮结束后服务核对目标文件的实际字节。未达到完成条件时，至少一个原生文件须出现当前磁盘上仍存在的新版本，才触发下一轮。回到该目标曾记录的旧版本不算进展。未确认写入、运行失败、无新版本和轮数耗尽都会暂停。自动调度依附当前服务进程，重启后需明确提交下一轮。

创建目标时可设置累计 `--max-tokens` 或 `--max-cost-usd`，费用预算要求当前模型有单价。每轮采用服务单轮上限和目标剩余额度中较严格的一项。目标查询返回已报告用量和剩余额度，余额无法确认时返回 null。自动续跑会在耗尽或余额不明时暂停，之后的提交也会拒绝启动。预算在模型返回后检查，单次请求仍可能超出阈值。

目标暂停后，使用 `harness goal-budget <id> --revision n --max-tokens <新累计上限>` 或 `--max-cost-usd <新累计上限>` 增加已有预算。调整保留历史消耗，返回新 revision 和余额。恢复状态和提交下一轮仍需明确执行。用量无法核实时，增加额度不会解除暂停。

使用 `goal-create --parent <目标 ID>` 创建同项目子目标。每个目标分别保存完成条件和轮次。父目标完成前，所有子目标都须完成。子目标用量计入各级父目标的累计额度，启动时采用各级剩余额度中较严格的一项。暂停父目标会取消其子树中的活动轮次。树最多四层子目标、每棵树最多 100 个后代。

## 只读子代理

执行、计划和目标运行可用 `delegate_readonly` 让独立子运行检查同一项目。子运行从委派指令和当前系统规则开始，只提供 read、list、search、glob、stat、read_output、search_output。父运行等待子结果，取消时会取消尚在执行的子运行。子运行有独立记录，通过 `harness children <run-id>` 查找，再用 `show` 查看。

`delegate_readonly_batch` 可并行提交两个独立的只读检查。结果按输入顺序返回，包含子运行 ID。每个子运行最多使用剩余 token 和费用预算的一半，token 向下取整。角色授权和子运行上限与单次委派一致。

父运行的事件流会在委派过程中记录 `Delegated run` 活动。创建子运行后即可用事件里的运行 ID 查看它。活动还包含角色、模型和状态，结束时沿用同一个活动标识。

每个父运行最多创建四个子运行，整个服务有两个独立的子代理执行槽，子代理不再委派。token 和费用预算由父子共享。子运行获得剩余额度，父运行扣除其已报告用量后才继续。无法核实用量时，启用预算的父运行停止。父运行用量报告单列 `delegated`。日统计和目标预算从实际子运行记录计入一次。

通过 `delegationModel` 或 `HARNESS_DELEGATION_MODEL` 指定子代理模型，默认使用主模型。子模型沿用服务协议、端点和认证，运行记录保存实际模型。父运行有费用预算时，子模型必须在 `modelPrices` 中配置单价才提供委派。

`harness mcp-list` 查看本机配置中的服务器名称、传输、开关和工具白名单。`harness mcp-inspect <名称>` 连接指定服务器，完成发现后输出实际暴露的工具名并关闭连接。两个命令都支持 `--profile` 和 `--cd`。配置项 `enabled: false` 跳过连接，`allowTools` 按服务器原始工具名筛选。运行记录显示发现结果。默认情况下，单个服务器启动、握手或 schema 校验失败时，其他服务器可继续加载。

为运行依赖的服务器配置 `required: true`。工具执行模式下，如果该服务器无法完成连接和发现，或缺少 `allowTools` 指定的任一工具，运行在调用模型前失败并记录服务器名称。工具仍需逐次批准。计划、纯文本、上下文压缩和只读委派等不连接 MCP 的运行不受影响。`mcp-inspect` 在同样的发现失败时输出失败状态。

每台 MCP 服务器可配置 `maxResponseBytes`，范围 1024 字节至 8 MiB，默认 8 MiB。stdio 使用 SDK 的读缓冲限制，远程连接在解析前限制每个 HTTP 响应体的解码字节数。SSE 长连接同样受单响应上限约束。

`discoveryTimeoutMs` 设置单台 MCP 服务器从启动连接到工具目录分页完成的总时限，默认 30000 毫秒，可设为 100 至 120000 毫秒。初始化和每页请求仍各有 15000 毫秒的上限。超时会关闭该连接并舍弃已发现的部分目录，已经发出的 Docker 操作及容器清理可能在时限之后才完成。可选服务器失败后继续发现其他服务器，必需服务器失败会阻止运行。发现后的工具调用使用自己的超时。

本地 MCP 插件可独立配置 `{ name: my-plugin, transport: docker, image: 'my-plugin:1' }`，可选 `args` 传给镜像入口点。使用本机 Docker Linux 引擎和已安装的可信镜像，入口点应使用标准输入输出传输 MCP。容器禁网、根文件系统只读，不挂载宿主目录，也不传入宿主环境变量和 Docker 客户端代理配置。镜像不得声明卷。容器提供可写的 `/tmp`，限制 CPU、内存和进程数。插件工具仍需逐次审批。正常关闭或取消会移除本次连接的容器。启用了 Docker MCP 的原生服务在持有存储锁时清理同一存储目录遗留的 MCP 容器，旧调用不重放。Docker 不可用时，服务仍可启动，随后在启动 Docker 插件前重试清理。未标记归属的旧容器和独立 CLI 创建的容器不参与恢复。终端沙箱与此配置独立。

已批准的 MCP 工具调用可通过进度通知更新运行活动。进度沿用该次工具调用的 ID 和 span，每次调用最多记录 32 条。进度是运行事件，工具的最终结果仍单独传给模型。

每次运行最多同时发现四台 MCP 服务器，按配置顺序合并发现的工具，工具目录总上限为 256 条。必需服务器在连接或发现期间失败会取消其余待发现连接，并等待已启动的连接清理。

`harness mcp-serve --workspace <id> [--url <本机服务地址>]` 把已有的 Harness 服务暴露为 stdio MCP 工具。客户端可以列出、启动、查看和取消指定项目内的运行。启动默认使用计划模式，执行模式也使用 ask 权限。查看工具返回待处理请求的摘要，审批和回答继续通过 Harness 客户端完成。

`harness_list_models` 返回服务的默认模型与命名路由，无需请求模型供应商。`harness_start_run` 可通过 `primaryRoute` 选择其中的命名路由，通过 `requireTerminalSandbox: true` 要求服务配置 Docker 终端后端。`harness_get_run` 返回实际模型、协议、路由和终端后端记录。

外部客户端可用 `harness_steer_run` 给同一项目的活动运行提交事件或指令。它返回队列 ID，随后可用 `harness_get_run` 查询交付状态，或通过 `harness_withdraw_instruction` 撤回尚未交付的指令。补充内容在下一次推理前进入上下文。

保留输出可用 `search_output` 按 ID 搜索区分大小写的字面文本，返回可交给 `read_output` 的 UTF-16 字符偏移。每页最多 20 个命中，单条片段最多 256 字符，每页搜索窗口最多 1 Mi 字符。未完成时返回 `complete: false` 和 `nextOffset`，读到文件末尾才返回总字符数。

## 本机服务认证与执行通道

设置进程环境变量 `HARNESS_SERVICE_TOKEN` 后启动服务，可启用单主体访问认证。同一环境下运行的 CLI、TUI 与 `mcp-serve` 自动向本机服务发送 Bearer 凭据，重定向被拒绝。服务继续限制 loopback、Host 与同源请求。API 未认证请求返回 401。令牌不写入运行记录或发现响应。

Web 用户先打开 `http://127.0.0.1:4173/auth`，在表单中输入令牌。认证后使用 HttpOnly、SameSite=Strict 会话 Cookie，服务重启后重新登录。令牌应由使用者设置并妥善保管。未设置变量时沿用本机信任模式。认证代表同一个服务所有者，具备服务内全部项目和审批权限。

发现接口和 `/api/harness/status` 返回 `authentication` 与 `executionPolicy`，运行记录的执行策略保存通道信息。`channels.terminal` 表示 host 或 docker，`files` 表示受工作区检查的宿主文件操作，`webFetch` 表示宿主公共网络请求，`mcp` 逐项标明 transport 及 host、docker 或 remote 执行位置。存量记录可能没有 channels。osSandbox=false 表示整个 Harness 进程仍在宿主执行，终端 Docker 隔离由 terminalBackend 与 channels 单独表达。
