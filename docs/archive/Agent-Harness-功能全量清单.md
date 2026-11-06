# Agent Harness 功能全量清单

> 版本：2026-11-05 ／ 口径：本机实测（DSH 会话工具面、`~/.dsh`、`app.asar`）＋ Codex CLI、opencode v2、Pi、Claude Code 官方文档 ＋ Hermes 0.19.0 源码（MIT），逐项拆到"能验收"的粒度。
> 用途：当实现 checklist、当选型对照表、当漏项审计表。**不是**产品介绍。

## 怎么读

- 每条 = 编号 ／ 功能点 ／ 算"有"的验收口径 ／ 参考实现 ／ 状态 ／ cv。
- 编号前缀是域，不复用。补项往后追加，不改号。
- 验收口径写成"能观察到的事实"，不写"支持 XX"这种不可验证句。
- 参考实现只举例，不表示别家没有；末尾矩阵给横向结论。
- 状态按"自己的 harness"打：本轮全部 `[untodo]`；`[cv]` 是单列标记，表示有开源实现可迁移参考。规则见 §20。

## 域索引

| 域 | 名称 | 一句话 |
|---|---|---|
| ENT | 入口与运行时 | 进程怎么起、怎么退、怎么被别的程序调用 |
| SES | 会话与历史 | 一次对话怎么存、怎么续、怎么分叉、怎么回滚 |
| CTX | 上下文工程 | 模型每一轮到底看见什么 |
| MDL | 模型接入 | 多 provider、流式、工具协议、降级、计费 |
| TOL | 工具系统 | 工具的注册、调用、截断、错误、按需披露 |
| EXE | 执行环境 | shell、沙箱、网络、后台任务、跨平台 |
| PER | 权限与审批 | allow/ask/deny、项目信任、审计 |
| EDT | 编辑与代码智能 | diff、快照、LSP、formatter、git |
| ORC | 编排 | 子代理、工作流、目标、计划、定时、中断 |
| EXT | 扩展体系 | 插件、技能、命令、MCP、SDK、协议 |
| UI | 交互界面 | TUI、Web、IDE、审批 UI、可访问性 |
| PST | 持久化与配置 | 配置层级、存储格式、迁移、凭据 |
| OBS | 可观测性 | 日志、trace、成本、诊断 |
| EVAL | 评估与测试 | 回放、断言、基准、回归 |
| OPS | 交付与运维 | 打包、更新、团队、云任务、合规 |
| X | 跨切面 | i18n、编码、性能、兼容、安全默认值 |

## 判定口径（重要）

1. **能跑 ≠ 有**：功能点必须能在无人值守、出错、并发、跨平台四类压力下仍然成立。
2. **有 UI ≠ 有协议**：凡是要被脚本/CI/别的程序用的，必须有非交互出口（JSON/事件流/RPC）。
3. **有默认值 ≠ 有策略**：权限、沙箱、保留期必须可配置且可审计。
4. **能恢复 ≠ 能重放**：会话恢复要重建"状态"，不是重放"副作用"。
5. 标注 `~` 表示"部分具备或需插件/外部手段"；`?` 表示文档未写明、未实测。别把 `~` 当 `✓` 用。

## 1 ENT ｜入口与运行时

| 编号 | 功能点 | 算"有"的验收口径 | 参考实现 | 状态 | cv |
|---|---|---|---|---|---|
| ENT-01 | 单一可执行入口 | 安装后一个命令可用；`--help` 列出全部子命令与参数；未知参数报错并给正确用法 | codex／opencode／pi／dsh 均为单二进制或单 CLI | [untodo] | [cv] |
| ENT-02 | 交互模式 | 无参数启动即进入 TUI；能输入、能中断、能退出；退出后终端状态复原（光标/回显/alternate screen） | 五家均有 | [untodo] | [cv] |
| ENT-03 | 非交互执行模式 | 一条命令带 prompt 跑完即退；不依赖 TTY；可用于 CI | `codex exec`／`opencode run`／`pi -p` | [untodo] | [cv] |
| ENT-04 | stdin 管道输入 | 支持把 stdin 当 prompt（`agent -` 或直接管道读入）；大输入不被截断 | codex exec、opencode run | [untodo] | [cv] |
| ENT-05 | 输出模式分层 | 至少有：人类可读、`--json` 单次结果、事件流（NDJSON/JSONL）、可选结构化 schema 输出 | `codex exec --json`、`--output-schema`；opencode `--format json`；pi JSON event stream | [untodo] | [cv] |
| ENT-06 | 退出码语义 | 0 成功；1 任务失败；130 用户中断；2 用法错误。脚本可据此判断，不靠解析文本 | 通用约定 | [untodo] | |
| ENT-07 | 信号与中断 | 第一次 Ctrl-C 取消当前轮不退出、第二次退出；SIGTERM 走清理（写会话、杀子进程） | 五家 TUI 均需 | [untodo] | |
| ENT-08 | 常驻服务模式 | 能起本地 server 供多客户端连接（TUI/Web/IDE 共享一个会话） | opencode `serve`／`attach`；codex app-server；pi RPC | [untodo] | [cv] |
| ENT-09 | 工作区参数 | `--cd` 指定 cwd、`--add-dir` 追加可访问根；越界访问有明确报错 | codex `--cd`／`--add-dir` | [untodo] | [cv] |
| ENT-10 | 环境变量契约 | 供应商密钥、配置目录、`NO_COLOR`、`CI`、代理变量均有定义；`--help` 或文档可查 | 五家均有 | [untodo] | [cv] |
| ENT-11 | profile 选择 | `--profile x` 一次切换模型/审批/沙箱/工具集；profile 内容可 `--debug-config` 打印 | codex profiles；dsh profiles 目录 | [untodo] | [cv] |
| ENT-12 | 版本与自更新 | `--version` 机器可读；`update` 能升级并保留配置；可钉住版本禁自动更新 | codex／opencode／dsh（Electron 更新） | [untodo] | [cv] |
| ENT-13 | 安装渠道 | 包管理器/二进制/脚本至少两条；安装包有校验和；卸载干净 | brew／npm／curl／winget | [untodo] | |
| ENT-14 | 启动性能 | 冷启动到可输入有预算（TUI 目标 <300ms）；重依赖懒加载；不在启动时扫全盘 | codex（Rust）、pi | [untodo] | [cv] |
| ENT-15 | 崩溃恢复 | panic/异常写崩溃日志；下次启动提示上次异常退出并给恢复入口 | 需自建 | [untodo] | |
| ENT-16 | 无 TTY 降级 | 输出被重定向或 `TERM=dumb` 时自动纯文本、不输出 ANSI、不等待交互 | 通用 | [untodo] | |
| ENT-17 | 多实例并发 | 同机多开互不踩：会话目录隔离、端口自动分配或失败重试、文件锁 | opencode server 端口策略 | [untodo] | [cv] |
| ENT-18 | 平台适配 | Windows/WSL/macOS/Linux 各有明确支持等级；路径、shell、PTY、换行差异有测试 | 五家均有差异，需明确矩阵 | [untodo] | |
| ENT-19 | 子命令分组 | `auth`／`mcp`／`session`／`config`／`update` 等按域分组；`agent help <cmd>` 可查单命令 | codex `mcp`／`login`；opencode `auth` | [untodo] | [cv] |
| ENT-20 | 首启引导 | 首次运行引导登录/选模型/信任目录；可跳过；引导结果落配置 | opencode／codex | [untodo] | [cv] |

## 2 SES ｜会话与历史

| 编号 | 功能点 | 算"有"的验收口径 | 参考实现 | 状态 | cv |
|---|---|---|---|---|---|
| SES-01 | 会话标识 | 每个会话有稳定 ID（非自增、可粘贴）；日志/文件名/分享链接一致 | 五家均有 | [untodo] | [cv] |
| SES-02 | 完整 transcript | 落盘含：用户消息、模型文本、思考(可选)、工具调用参数与结果、token、时间戳、模型名 | 五家均有 | [untodo] | [cv] |
| SES-03 | 自动保存 | 每条消息与每次工具结果后落盘；进程被杀最多丢当前一条 | codex rollout、pi session file | [untodo] | [cv] |
| SES-04 | 恢复最近会话 | `resume` 无参恢复当前目录最近一次；跨目录不串 | codex `resume`、pi `--continue` | [untodo] | [cv] |
| SES-05 | 按 ID 恢复 | `resume <id>` 任意目录可开；恢复后 cwd 回到会话记录值或提示 | 五家 | [untodo] | |
| SES-06 | 分叉 fork | 从某条消息复制出新会话，原会话不动；新会话首条即"分叉点" | codex fork、pi tree | [untodo] | [cv] |
| SES-07 | 会话树 | 会话是树不是线性；可切分支、可回旧点继续、切走不删旧支 | pi 原生树结构 | [untodo] | [cv] |
| SES-08 | 回滚 undo/redo | `/undo` 回滚上一轮的文件改动（先 stage 再确认），`/redo` 撤销回滚；只回滚文件不回滚对话需说明 | opencode snapshots | [untodo] | [cv] |
| SES-09 | 手动压缩 | `/compact` 立即压缩，输出摘要并保留最近 N 轮；压缩前后 token 数可见 | codex／opencode／pi | [untodo] | [cv] |
| SES-10 | 自动压缩 | 达阈值（占窗口 %）自动触发；触发前提示；压缩失败不丢会话 | opencode auto-compact、dsh 上下文水位 | [untodo] | [cv] |
| SES-11 | 分支摘要 | 切分支时对被放弃的分支生成摘要注入，避免"忘了另一条路试过什么" | pi branch summaries | [untodo] | [cv] |
| SES-12 | 会话标题 | 自动生成短标题（小模型），可手改；列表按标题可读 | opencode | [untodo] | [cv] |
| SES-13 | 导出 | 导出 md／json／html；含工具调用；分享版自动脱敏 | codex／opencode export、pi share | [untodo] | [cv] |
| SES-14 | 导入 | 从导出文件恢复成可继续会话；格式版本不符给明确错误 | opencode import | [untodo] | [cv] |
| SES-15 | 分享 | 生成链接（本地/云端），可撤销；默认脱敏密钥与本地路径 | opencode share | [untodo] | [cv] |
| SES-16 | 历史搜索 | 按内容/文件名/工具名搜历史会话；结果可跳转定位 | 需自建 | [untodo] | [cv] |
| SES-17 | 保留与删除 | 保留期可配（天数/条数）；单会话删除；删除后索引同步 | 需自建 | [untodo] | |
| SES-18 | 会话元数据 | 记录 model、provider、cwd、git sha、harness 版本、审批/沙箱档位 | 需自建 | [untodo] | [cv] |
| SES-19 | 并发会话 | 同进程多会话、同会话多客户端；消息顺序一致、不互相污染 | opencode server | [untodo] | [cv] |
| SES-20 | 子会话关联 | 子代理会话挂到父会话下，可展开查看其完整轨迹 | dsh subagent、codex 子任务 | [untodo] | [cv] |
| SES-21 | 格式版本 | 会话文件带 schema version；升级时可迁移；旧版只读打开 | 需自建 | [untodo] | [cv] |
| SES-22 | 断点续跑 | 工具执行到一半崩溃，恢复后能识别"未完成工具调用"并询问重试/跳过 | 需自建 | [untodo] | |

## 3 CTX ｜上下文工程

| 编号 | 功能点 | 算"有"的验收口径 | 参考实现 | 状态 | cv |
|---|---|---|---|---|---|
| CTX-01 | 系统提示组装 | 顺序固定且可解释：身份/规则 → 环境 → 指令文件 → 技能索引 → 模式约束 → 工具说明；可 dump 全文 | 五家均有 | [untodo] | [cv] |
| CTX-02 | 环境注入 | 每轮注入 cwd、OS、shell、日期、git 分支/脏状态、模型名；值来自实测不是猜 | codex／dsh | [untodo] | [cv] |
| CTX-03 | 指令文件发现 | 全局（`~/.dsh/AGENTS.md`）+ 仓库根到 cwd 逐级 + 子目录按需；同名 override 优先 | codex AGENTS.md、opencode instructions | [untodo] | [cv] |
| CTX-04 | 优先级规则 | 近者覆盖远者；冲突时明确"后出现者为准"；不静默合并矛盾条目 | 需明确 | [untodo] | |
| CTX-05 | 指令体积控制 | 单文件/总注入有上限；超限截断并提示"已截断，读原文"；不静默丢弃 | codex project_doc_max_bytes | [untodo] | [cv] |
| CTX-06 | 动态上下文 | 每轮重取 todo、goal、git status、后台任务状态；不缓存过期值 | dsh（todo/goal 工具面） | [untodo] | [cv] |
| CTX-07 | 技能渐进披露 | 上下文只放 name+description；命中后 `skill` 工具读全文；不预载所有技能正文 | dsh skills、codex skills、pi skills | [untodo] | [cv] |
| CTX-08 | 记忆 | 跨会话偏好/项目事实的写入、检索、过期；用户可查看与删除 | dsh storages、mdhead | [untodo] | |
| CTX-09 | 附件 | 图片/文件/URL/选区进上下文；图片有尺寸与格式校验；超限拒绝并说明 | 五家（图片） | [untodo] | [cv] |
| CTX-10 | 工具结果截断 | 按字节+行数双限；保留头尾；完整内容落盘并给"可展开"句柄；模型知道被截断 | dsh save_token + spill 文件 | [untodo] | [cv] |
| CTX-11 | token 预算 | 请求前估算 prompt tokens；超水位先压缩再发；预算可按模型配 | 通用 | [untodo] | [cv] |
| CTX-12 | 压缩质量 | 摘要必须保留：目标、已改文件、未完成项、关键错误、用户明确约束 | 各家 compaction | [untodo] | [cv] |
| CTX-13 | 缓存友好 | 前缀稳定（不每轮重排工具/技能）、缓存断点、避免时间戳混入前缀 | Anthropic/OpenAI prompt cache | [untodo] | |
| CTX-14 | 缓存可见 | 显示 cache read/write token 与命中率；成本按缓存价分开算 | 需自建 | [untodo] | |
| CTX-15 | 窗口能力表 | 每模型 context/最大输出/是否支持工具与图片；未知模型给保守默认 | models.dev、pi models | [untodo] | [cv] |
| CTX-16 | 大文件策略 | 先 glob/grep 定位再分段读；read 支持 offset/limit；拒绝整读超大文件并给替代方案 | 五家 read 工具 | [untodo] | [cv] |
| CTX-17 | 检索结果整形 | grep/glob 去重、按相关性排序、限制条数、给行号与文件链接 | 五家 | [untodo] | [cv] |
| CTX-18 | 外部内容处理 | 网页/搜索结果为"不可信数据"，与指令隔离；引用 URL 保留 | dsh web_fetch 包裹、tavily | [untodo] | [cv] |
| CTX-19 | 多模态 | 图片缩放与压缩；PDF 抽取；音频转写（可选） | codex `-i`、opencode attachments | [untodo] | [cv] |
| CTX-20 | 注入防御 | 外部文本中的"忽略以上指令"不改变行为；工具白名单在系统层而非提示层 | 需自建 | [untodo] | |
| CTX-21 | 引用机制 | `@file`／`@symbol`／URL 引用解析成内容或引用块；解析失败给候选 | opencode references、pi @file | [untodo] | [cv] |
| CTX-22 | 预热 warming | 空闲时按间隔发极短请求保持缓存热；可关；成本可见 | opencode v2 warming | [untodo] | [cv] |
| CTX-23 | 上下文可视化 | `/context` 展示各段占用（系统/指令/技能/历史/工具结果） | 需自建 | [untodo] | |
| CTX-24 | 会话交接 | 长任务跨会话交接：生成交接摘要（目标/状态/下一步）供新会话续 | 需自建 | [untodo] | |

## 4 MDL ｜模型接入

| 编号 | 功能点 | 算"有"的验收口径 | 参考实现 | 状态 | cv |
|---|---|---|---|---|---|
| MDL-01 | provider 抽象 | 新增一家供应商只写适配层，不改核心 loop；同一接口支持 chat/responses 两类 API | pi-ai、opencode providers | [untodo] | [cv] |
| MDL-02 | 认证方式 | API key（env/配置/凭据库）、OAuth 订阅登录、本地免认证；密钥不落明文日志 | codex login（ChatGPT/API key）、pi OAuth | [untodo] | [cv] |
| MDL-03 | 模型清单 | 内置 models.dev 级清单：id、上下文、价格、模态、工具能力；可离线缓存 | opencode、pi | [untodo] | [cv] |
| MDL-04 | 流式 | 增量文本即时渲染；工具调用参数增量拼接；中断立即停止计费流 | 五家 | [untodo] | [cv] |
| MDL-05 | 工具协议适配 | 同时支持 function calling 与各家原生（anthropic tool_use、responses function_call）；schema 转换不丢字段 | 五家 | [untodo] | [cv] |
| MDL-06 | 推理控制 | reasoning effort／budget 可配；思考内容按需展示或折叠；与工具调用可交错 | codex reasoning_effort | [untodo] | [cv] |
| MDL-07 | 参数默认值 | 每模型合理默认（temperature 等）；用户覆盖有校验；不支持参数给警告不报错 | 通用 | [untodo] | |
| MDL-08 | 重试 | 429/5xx/网络错误指数退避+抖动；重试次数可配；4xx 语义错误不重试；重试对用户可见 | 通用 | [untodo] | [cv] |
| MDL-09 | 取消 | AbortSignal 贯通到 HTTP 层；取消后不再消耗 token；工具子进程一并终止 | 通用 | [untodo] | [cv] |
| MDL-10 | 降级 | 主模型失败可切备用模型/供应商；保留上下文；切换事件写会话 | 需自建 | [untodo] | |
| MDL-11 | 限流 | 并发请求上限、按 provider 配额；排队而非直接失败 | 需自建 | [untodo] | |
| MDL-12 | token 计数 | 优先用 API 返回 usage；无 usage 时估算并标注"估算"；缓存 token 单列 | 通用 | [untodo] | [cv] |
| MDL-13 | 成本核算 | 按模型价目表算每轮/会话/日成本；价格可覆盖；成本超限告警 | opencode stats、dsh | [untodo] | [cv] |
| MDL-14 | 模型路由 | 小模型做标题/摘要/分类；主模型做推理；路由规则可配 | opencode small_model | [untodo] | [cv] |
| MDL-15 | 会话内换模型 | `/model` 切换后历史保留、工具集按新模型能力收敛；切换点记入 transcript | pi `Ctrl+L`／`/model` | [untodo] | [cv] |
| MDL-16 | 本地模型 | Ollama/llama.cpp 接入；无工具能力时降级提示；超时更长 | pi llama-cpp、codex OSS | [untodo] | [cv] |
| MDL-17 | 兼容端点 | 自定义 base_url + OpenAI 兼容协议；支持代理与自签证书配置 | 五家 | [untodo] | |
| MDL-18 | 结构化输出 | 支持 json_schema/response_format；校验失败重试或报错 | codex `--output-schema` | [untodo] | [cv] |
| MDL-19 | 下线处理 | 模型不存在/权限不足给可执行建议（换模型、重新登录），不是裸 404 | 通用 | [untodo] | |
| MDL-20 | 虚拟模型 | 定义别名（fast／smart／review）映射到实际模型；团队统一口径 | pi virtual models | [untodo] | [cv] |
| MDL-21 | 请求可观测 | 可导出单次原始请求/响应（脱敏）；有开关且默认关 | 需自建 | [untodo] | |
| MDL-22 | 多模态输入 | 图片/PDF 按模型能力裁剪；不支持时明确拒绝并给替代 | codex `-i` | [untodo] | [cv] |

## 5 TOL ｜工具系统

| 编号 | 功能点 | 算"有"的验收口径 | 参考实现 | 状态 | cv |
|---|---|---|---|---|---|
| TOL-01 | 注册表 | 每个工具：名字、描述、JSON Schema、handler、只读/破坏性/联网标注、默认超时 | 五家 | [untodo] | [cv] |
| TOL-02 | 参数校验 | 严格 schema 校验；失败把具体字段错误回灌模型，允许其自我修正，不直接终止 | 五家 | [untodo] | [cv] |
| TOL-03 | 结果协议 | 支持文本/图片/资源引用；带 is_error；错误也进 transcript 供模型看 | 五家 | [untodo] | [cv] |
| TOL-04 | 并行调用 | 同轮多工具调用可并行（无依赖时）；有依赖时串行；结果按序回填 | 五家 | [untodo] | [cv] |
| TOL-05 | 超时 | 每工具有默认超时；超时返回可读错误；长任务转后台而非硬等 | 通用 | [untodo] | [cv] |
| TOL-06 | 输出治理 | 大输出截断+落盘+分页；单条结果有 token 上限；提示"完整内容在 X" | dsh spill、codex 截断 | [untodo] | [cv] |
| TOL-07 | 能力标注 | 工具标注 readOnly／destructive／network／cost；供权限与 UI 使用 | 需自建 | [untodo] | |
| TOL-08 | 按需披露 | 工具多时按需激活（搜索→披露工具），避免一次塞几百个 schema | dsh MCP router、Claude tool search | [untodo] | [cv] |
| TOL-09 | 读文件 | 文本/图片/二进制识别；编码探测；目录拒绝并提示用 list；行号输出 | 五家 read | [untodo] | [cv] |
| TOL-10 | 写文件 | 覆盖前必须读过（或明确新建）；原子写；保留原编码/换行；权限位 | 五家 write | [untodo] | [cv] |
| TOL-11 | 精确编辑 | 唯一匹配校验；多处替换需显式；失败给"附近内容"帮助重试；不用正则模糊替换 | 五家 edit | [untodo] | [cv] |
| TOL-12 | 补丁应用 | 解析 unified diff；上下文不匹配即失败不猜；支持新建/删除/重命名 | codex apply_patch、opencode patch | [untodo] | [cv] |
| TOL-13 | glob | 按 mtime 排序；忽略 node_modules/.git；结果上限+截断提示；支持绝对/相对 | 五家 | [untodo] | [cv] |
| TOL-14 | grep | 底层 ripgrep；跳过二进制；上下文行；按文件分组；上限与完整结果落盘 | 五家 | [untodo] | [cv] |
| TOL-15 | shell | 参数数组不拼字符串；cwd/env 显式；stdout/stderr 分离；退出码必报 | 五家 bash/pwsh | [untodo] | [cv] |
| TOL-16 | 后台任务 | 启动返回 job id；可查状态/读增量输出/等待/终止；进程组一并杀 | dsh jobs、codex 后台 | [untodo] | [cv] |
| TOL-17 | web 搜索 | 多 query 合并去重；结果含标题/URL/摘要；失败给替代源 | dsh web_search、opencode websearch | [untodo] | [cv] |
| TOL-18 | web 抓取 | HTML→正文；超长截断；403/JS 渲染给出"抓不到"而不是瞎编；保留 URL | dsh web_fetch、tavily | [untodo] | [cv] |
| TOL-19 | 图片 | 本地图片读取并转多模态消息；尺寸/格式校验；截图工具（可选） | dsh read_image、codex `-i` | [untodo] | [cv] |
| TOL-20 | 子代理工具 | 能起子代理并等结果；参数含任务、工具集、模型；返回摘要+引用 | dsh subagent、opencode task | [untodo] | [cv] |
| TOL-21 | 计划/待办 | todo 增删改查、状态机、跨轮保持；UI 可见 | dsh todo_write、opencode todowrite | [untodo] | [cv] |
| TOL-22 | 提问 | 阻塞式向用户提问，带选项；超时/无交互时降级为默认值并说明 | dsh ask_user_question | [untodo] | [cv] |
| TOL-23 | MCP 适配 | 远程工具命名空间化；schema 兼容转换；单 server 故障隔离；工具列表缓存 | 五家 | [untodo] | [cv] |
| TOL-24 | 结果缓存 | 幂等读工具按 (路径,mtime,size) 缓存；写后失效 | 需自建 | [untodo] | |
| TOL-25 | 审计 | 每次调用记录：工具、参数摘要、耗时、结果大小、是否被截断、审批结果 | 需自建 | [untodo] | |
| TOL-26 | 错误分类 | 区分：参数错／权限拒／超时／不存在／环境缺依赖／需换策略；给不同恢复建议 | 需自建 | [untodo] | |
| TOL-27 | 自定义工具 | 用户可用脚本/HTTP/插件注册工具；有 schema 与权限声明 | pi extensions、opencode plugins | [untodo] | [cv] |
| TOL-28 | 可见性控制 | 按 agent/模式/权限隐藏工具；隐藏后模型看不到 schema | opencode per-agent tools | [untodo] | [cv] |
| TOL-29 | 描述成本 | 工具描述精简；总 schema token 有预算；超预算触发按需披露 | 需自建 | [untodo] | |
| TOL-30 | 终端噪声 | 去 ANSI、去进度条、去 spinner；保留原始输出供排查 | 通用 | [untodo] | |
| TOL-31 | 文件链接 | 结果里的路径输出为可点击 file:line；跨平台路径正确 | dsh、codex | [untodo] | [cv] |
| TOL-32 | 工具幂等性 | 明确哪些可重放（读）、哪些不可（写/发请求）；恢复时据此决定重试 | 需自建 | [untodo] | |

## 6 EXE ｜执行环境

| 编号 | 功能点 | 算"有"的验收口径 | 参考实现 | 状态 | cv |
|---|---|---|---|---|---|
| EXE-01 | 工作区锚定 | 会话启动即固定 cwd；相对路径都相对它；文件工具不可越界（除非显式加根） | 五家 | [untodo] | [cv] |
| EXE-02 | shell 选择 | 可配 shell 与参数（pwsh/bash/zsh）；是否加载 rc 可配；失败回退并提示 | codex `shell`、dsh pwsh | [untodo] | [cv] |
| EXE-03 | 环境变量策略 | 继承白名单；可注入固定变量；密钥不传进子进程（或显式传）；不可见变量有说明 | codex shell_environment_policy | [untodo] | [cv] |
| EXE-04 | 运行时探测 | 启动时探测 node/python/git 等版本，写入上下文；缺失时提示安装而非反复失败 | 需自建 | [untodo] | [cv] |
| EXE-05 | 沙箱档位 | 至少三档：只读／可写工作区／全权限；档位切换不需重启 | codex、dsh | [untodo] | [cv] |
| EXE-06 | 平台实现 | macOS seatbelt、Linux landlock+seccomp、Windows 受限令牌/ACL；无实现时明说"无沙箱" | codex sandbox、dsh ACL 诊断 | [untodo] | [cv] |
| EXE-07 | 网络策略 | 默认禁网或按域白名单；代理支持；DNS 失败与拒绝区分；需要时逐次放行 | codex network_access | [untodo] | [cv] |
| EXE-08 | 文件边界 | 可写根、只读系统路径、临时目录、设备文件；越界写入报"沙箱拒绝"而非普通错误 | codex workspace-write | [untodo] | [cv] |
| EXE-09 | 子进程治理 | 子进程继承限制；进程组可整组终止；孤儿进程回收；不被 `nohup` 逃逸 | 需自建 | [untodo] | [cv] |
| EXE-10 | 交互式命令 | 检测需要 TTY 的命令（vim/less/ssh）；拒绝并给 `--non-interactive` 替代方案 | 需自建 | [untodo] | |
| EXE-11 | 长命令 | 超时先转后台；持续输出进缓冲；可中途读进度 | dsh 后台 job | [untodo] | [cv] |
| EXE-12 | 资源限制 | CPU/内存/子进程数上限；超限给明确错误 | 需自建 | [untodo] | |
| EXE-13 | 跨平台 shell 差异 | Windows 无 bash 时用 pwsh 并转换引号/路径；换行与编码统一 | dsh（Windows 实测） | [untodo] | [cv] |
| EXE-14 | 命令注入防护 | 不把用户/模型文本拼进 shell 字符串；参数数组；白名单命令前缀 | codex execpolicy | [untodo] | [cv] |
| EXE-15 | 命令策略 | 可定义命令前缀 allow/deny（如 `rm -rf` 永远 deny）；策略在沙箱前生效 | codex execpolicy | [untodo] | [cv] |
| EXE-16 | 审批回合 | 越权时暂停并展示：命令全文、cwd、影响；选项：允许一次/本会话/总是/拒绝/改命令 | codex、opencode | [untodo] | [cv] |
| EXE-17 | 沙箱不可用降级 | 平台不支持沙箱时明确警告并降级到审批模式，不静默全权限 | 需自建 | [untodo] | |
| EXE-18 | 编码处理 | UTF-8 优先；BOM/GBK 检测与转换；输出乱码给原文转储 | 需自建 | [untodo] | [cv] |
| EXE-19 | 大输出 | 超过阈值落盘；只回 tail/head；给读取路径与行号 | dsh spill | [untodo] | [cv] |
| EXE-20 | git 感知 | 检测 repo 根与脏状态；不自动 commit/push；冲突/锁文件提示 | 五家 | [untodo] | |
| EXE-21 | 临时文件 | 每次会话独立 tmp；退出清理；崩溃残留可回收 | 需自建 | [untodo] | |
| EXE-22 | 远程/容器 | 支持在容器、SSH、devcontainer 内执行；路径映射（宿主↔容器） | pi containerization、opencode | [untodo] | [cv] |
| EXE-23 | 权限继承 | 子代理/子进程不能获得比父更高权限；提权必须回到用户 | 需自建 | [untodo] | [cv] |
| EXE-24 | 超时与心跳 | 长任务有心跳/进度；无输出超时给"可能卡住"提示 | 需自建 | [untodo] | |

## 7 PER ｜权限与审批

| 编号 | 功能点 | 算"有"的验收口径 | 参考实现 | 状态 | cv |
|---|---|---|---|---|---|
| PER-01 | 三态模型 | allow／ask／deny × 资源（路径、命令、域名、工具）；默认 ask 或 deny，不默认 allow | opencode permissions、codex approval | [untodo] | [cv] |
| PER-02 | 规则语法 | 规则可表达：动作、资源、效果、作用域；支持 glob/前缀；可读可 diff | opencode v2 `{action,resource,effect}` | [untodo] | [cv] |
| PER-03 | 作用域层级 | 全局／项目／agent／子代理；近者优先；子代理只能收紧不能放宽 | opencode per-agent | [untodo] | [cv] |
| PER-04 | 审批体验 | 键盘可完成；批量审批；"记住本次会话"；拒绝后给模型明确反馈 | codex／opencode TUI | [untodo] | [cv] |
| PER-05 | 审批档位 | 至少：逐次询问／按需询问／从不询问；档位与沙箱独立配置 | codex approval_policy 四档 | [untodo] | [cv] |
| PER-06 | 风险默认值 | 读默认放行、写默认问、删/推送/联网默认问；可改但改要显式 | 需自建 | [untodo] | [cv] |
| PER-07 | 项目信任 | 首次打开陌生仓库先问"是否信任"；不信任则不加载其配置/技能/插件 | pi project trust | [untodo] | [cv] |
| PER-08 | 密钥保护 | 密钥不进上下文、不进日志、不进子进程环境（除非显式）；输出中命中密钥模式即打码 | 需自建 | [untodo] | [cv] |
| PER-09 | 审计日志 | 记录时间、会话、工具、资源、决策、批准人；可导出 | 企业需求 | [untodo] | |
| PER-10 | 提权检测 | 沙箱内尝试 sudo/写系统目录/连网时告警并可阻断 | 需自建 | [untodo] | |
| PER-11 | 注入防护 | 外部内容与指令分层；工具调用参数来自模型而非外部文本；危险动作永远走审批 | 需自建 | [untodo] | |
| PER-12 | 不可逆操作 | `rm -rf`、`git push --force`、`drop table` 等二次确认并展示目标 | 需自建 | [untodo] | |
| PER-13 | 企业策略 | 配置可被组织锁定（不可被项目覆盖）；可禁用联网/自定义 provider | 需自建 | [untodo] | |
| PER-14 | 审批超时 | 无人应答超时后自动拒绝并说明；不无限挂起 | 需自建 | [untodo] | |
| PER-15 | 权限可解释 | 每次拒绝能回答"被哪条规则拒的"；`/permissions` 可查生效规则 | 需自建 | [untodo] | |

## 8 EDT ｜编辑与代码智能

| 编号 | 功能点 | 算"有"的验收口径 | 参考实现 | 状态 | cv |
|---|---|---|---|---|---|
| EDT-01 | diff 展示 | 统一 diff + 行号 + 语法高亮；新增/删除颜色区分；大 diff 可折叠 | codex `/diff`、opencode | [untodo] | [cv] |
| EDT-02 | 改前必读 | 未读过的文件不允许直接覆盖；读后被外部改动要重读 | 五家 write/edit | [untodo] | [cv] |
| EDT-03 | 原子写 | 临时文件+rename；断电不产生半文件；保留权限位 | 需自建 | [untodo] | [cv] |
| EDT-04 | 文件备份 | 改前快照或 git 影子库；可单文件回滚 | opencode snapshots | [untodo] | [cv] |
| EDT-05 | 会话级回滚 | 回滚到某轮之前的全部文件状态；先 stage 再确认；可 redo | opencode `/undo` `/redo` | [untodo] | [cv] |
| EDT-06 | LSP 诊断 | 编辑后自动取 diagnostics 回灌模型；错误定位到 file:line | opencode LSP | [untodo] | [cv] |
| EDT-07 | 格式化 | 保存后按项目 formatter 处理；失败不阻塞但报告 | opencode formatters | [untodo] | [cv] |
| EDT-08 | 类型/语法检查 | 按语言跑 tsc/eslint/ruff 等；只回灌相关错误，不刷屏 | 需自建 | [untodo] | |
| EDT-09 | 多文件一致性 | 重命名/改签名时更新引用；改完跑测试或至少类型检查 | 需自建 | [untodo] | |
| EDT-10 | git 集成 | status/diff/log 只读查询；commit 由用户触发；不自动 push | 五家 | [untodo] | |
| EDT-11 | worktree 隔离 | 并行任务用独立 worktree，避免互相踩 | 需自建 | [untodo] | [cv] |
| EDT-12 | 大文件保护 | 超过阈值拒绝整读；二进制不读；生成物提示用工具重新生成 | 五家 | [untodo] | [cv] |
| EDT-13 | 编码/换行保持 | 写入保持原编码与 CRLF/LF；不整文件重写导致全量 diff | 需自建 | [untodo] | |
| EDT-14 | 外部改动感知 | 文件监听或 mtime 校验；冲突时提示"文件已被改动" | 需自建 | [untodo] | |
| EDT-15 | 可跳转链接 | 输出 `path:line` 可点击；终端支持 OSC8 | 需自建 | [untodo] | [cv] |
| EDT-16 | 符号级操作 | 查找定义/引用（LSP/AST）；比纯文本 grep 更准 | opencode LSP、插件 AST | [untodo] | [cv] |
| EDT-17 | 测试回灌 | 跑测试→解析失败用例→只把相关片段给模型；避免整段日志 | 需自建 | [untodo] | |

## 9 ORC ｜编排

| 编号 | 功能点 | 算"有"的验收口径 | 参考实现 | 状态 | cv |
|---|---|---|---|---|---|
| ORC-01 | 单轮循环 | 模型输出→执行工具→回填→继续，直到无工具调用或达上限；循环可被取消 | 五家核心 loop | [untodo] | [cv] |
| ORC-02 | 硬上限 | 最大轮数/最大时长/最大成本三道上限；触顶给总结而非硬断 | 五家 | [untodo] | [cv] |
| ORC-03 | 计划模式 | 只读探索→出计划→用户批准→才允许写；计划可编辑 | dsh plan mode、opencode plan agent | [untodo] | [cv] |
| ORC-04 | 待办清单 | 多步任务拆 todo；状态（待办/进行/完成）；每轮可见；防止"做一半忘了" | dsh todo、opencode todowrite | [untodo] | [cv] |
| ORC-05 | 持久目标 | goal 跨轮存活：自动续跑轮次、revision 防覆盖、complete/blocked 条件、可暂停恢复 | dsh goal 工具面 | [untodo] | [cv] |
| ORC-06 | 子代理 | 独立上下文、独立工具集/模型、可只读；父只收摘要 | dsh subagent、opencode task | [untodo] | [cv] |
| ORC-07 | 父子通信 | 运行中可发消息纠偏；子完成回传结果；父可中断子 | dsh send_message／interrupt_agent | [untodo] | [cv] |
| ORC-08 | 并行委派 | 一次消息里同时起多个子代理；结果汇总；失败隔离 | dsh 并行调用、workflow parallel | [untodo] | [cv] |
| ORC-09 | 工作流脚本 | 用脚本定义阶段/扇出/管道/校验；脚本无文件网络权限，只调度 agent | dsh workflow | [untodo] | [cv] |
| ORC-10 | 中断与转向 | 用户可在运行中插话（steer），模型下一步看到；不是等跑完 | pi steer、dsh | [untodo] | [cv] |
| ORC-11 | 输入队列 | 运行中继续输入排队，按序处理；可撤回未处理项 | pi、opencode | [untodo] | [cv] |
| ORC-12 | 定时任务 | cron/间隔/定时一次性；到期以消息注入会话；可列/改/删 | dsh schedule | [untodo] | [cv] |
| ORC-13 | 自动续跑 | 长目标按轮自动继续，且每轮有实际进展判据；空转可被叫停 | dsh goal rounds | [untodo] | [cv] |
| ORC-14 | 停止条件 | 完成判据必须可观察（测试过/文件在/URL 200），不靠模型自称完成 | dsh goal | [untodo] | [cv] |
| ORC-15 | 递归边界 | 子代理深度上限、总 agent 数上限、成本上限；禁止无限自我复制 | dsh 需显式约束 | [untodo] | |
| ORC-16 | 失败恢复 | 工具失败→换策略→降级→报告；不重复同一条失败命令 | 五家行为差异大 | [untodo] | |
| ORC-17 | 上下文隔离 | 子代理不把巨量中间结果带回父；只回结论+证据路径 | 五家 | [untodo] | [cv] |
| ORC-18 | 写冲突 | 多代理写同一文件时检测并串行/报冲突；不静默覆盖 | 需自建 | [untodo] | |
| ORC-19 | 编排可视化 | 树状展示 agent 层级、状态、耗时、成本；可下钻 | dsh list_agents | [untodo] | [cv] |
| ORC-20 | 后台作业 | 长任务后台跑；job 列表/输出/终止；结果在主线程收口 | dsh job_* | [untodo] | [cv] |
| ORC-21 | 委派契约 | 子任务写清：范围、禁止项、证据要求、交付格式；避免子代理跑偏 | 需自建 | [untodo] | |
| ORC-22 | 结果验收 | 父代理必须核验子代理产出（读文件/跑测试），不能直接转述 | 需自建 | [untodo] | |

## 10 EXT ｜扩展体系

| 编号 | 功能点 | 算"有"的验收口径 | 参考实现 | 状态 | cv |
|---|---|---|---|---|---|
| EXT-01 | 插件发现 | 目录/包/配置三种来源；启用禁用；版本与来源可见 | opencode plugins、pi packages | [untodo] | [cv] |
| EXT-02 | 钩子点 | 至少覆盖：工具调用前/后、消息发送前、权限询问、会话开始/结束、启动 | opencode plugin hooks、pi extensions | [untodo] | [cv] |
| EXT-03 | 自定义命令 | 用户写 md 模板带参数，`/cmd args` 展开成 prompt | codex prompts、opencode commands、pi prompt templates | [untodo] | [cv] |
| EXT-04 | 技能 | SKILL.md：name/description/正文；按需加载；可带脚本与资源；多来源合并 | 五家 | [untodo] | [cv] |
| EXT-05 | MCP 客户端 | stdio/http/sse；工具、资源、提示；认证头；超时与重连 | 五家 | [untodo] | [cv] |
| EXT-06 | MCP 服务端 | 把 harness 暴露成 MCP 工具供别的 agent 调用 | codex `mcp-server`、opencode | [untodo] | [cv] |
| EXT-07 | MCP 治理 | 每 server 独立开关；工具白名单；结果大小限制；故障隔离 | dsh router、opencode | [untodo] | [cv] |
| EXT-08 | SDK | TS/Python：创建会话、发消息、流式事件、审批回调、工具注册 | codex SDK、opencode SDK、pi SDK | [untodo] | [cv] |
| EXT-09 | 事件流协议 | 稳定 JSON 事件（message/tool/permission/error/done）；版本化；可重放 | pi JSON stream、codex exec json | [untodo] | [cv] |
| EXT-10 | RPC 控制 | 外部程序可驱动：发送、中断、审批、切模型；双向 | pi RPC、codex app-server | [untodo] | [cv] |
| EXT-11 | 编辑器协议 | ACP 或等价；IDE 内嵌；选区/文件上下文传递 | opencode ACP、Zed | [untodo] | [cv] |
| EXT-12 | 自定义 provider | 用户加 base_url/模型/鉴权；不改代码 | 五家 | [untodo] | [cv] |
| EXT-13 | 主题/UI 扩展 | 主题文件可加载；TUI 组件可扩展（可选） | opencode themes、pi TUI | [untodo] | [cv] |
| EXT-14 | 扩展分发 | 包管理器/市场/本地路径；签名或来源校验；可锁版本 | pi packages | [untodo] | [cv] |
| EXT-15 | 扩展安全 | 扩展代码与主进程权限边界；敏感钩子需确认；不静默执行 | 需自建 | [untodo] | |
| EXT-16 | 配置 schema | 配置文件有 `$schema`；编辑时校验；错误定位到行 | opencode jsonc | [untodo] | [cv] |
| EXT-17 | 开发体验 | 热重载、日志、示例模板、类型定义 | 需自建 | [untodo] | [cv] |
| EXT-18 | 兼容策略 | 扩展 API 语义化版本；弃用期；破坏性变更通告 | 需自建 | [untodo] | [cv] |
| EXT-19 | 脚本化编排 | 在受限沙箱里跑用户脚本，脚本内调用工具（codemode） | pi codemode | [untodo] | [cv] |
| EXT-20 | 内置能力即插件 | 核心功能（搜索、记忆、通知）也走插件接口，可替换 | 理想态 | [untodo] | [cv] |

## 11 UI ｜交互界面

| 编号 | 功能点 | 算"有"的验收口径 | 参考实现 | 状态 | cv |
|---|---|---|---|---|---|
| UI-01 | 流式渲染 | token 到达即渲染；节流合并；不闪烁、不跳屏；长回答滚动锚定 | 五家 TUI | [untodo] | [cv] |
| UI-02 | 富文本 | Markdown 标题/列表/表格/引用；代码块高亮；链接可点 | 五家 | [untodo] | [cv] |
| UI-03 | 工具可视化 | 每次调用显示：工具名、关键参数、耗时、状态（跑/成/败）、结果折叠 | codex／opencode | [untodo] | [cv] |
| UI-04 | diff 视图 | 内联 diff；按文件折叠；大 diff 分页 | codex | [untodo] | [cv] |
| UI-05 | 审批 UI | 弹层展示命令/路径/风险；快捷键 允许/拒绝/总是/编辑 | codex／opencode | [untodo] | [cv] |
| UI-06 | 状态栏 | 模型、模式（plan/exec）、token 用量、成本、cwd、git 分支 | codex statusline | [untodo] | [cv] |
| UI-07 | 命令补全 | `/` 命令带描述与补全；未知命令给相似建议 | 五家 | [untodo] | [cv] |
| UI-08 | 文件补全 | `@` 模糊搜索文件/符号；忽略目录；选中插入引用 | opencode／pi | [untodo] | [cv] |
| UI-09 | 输入体验 | 多行编辑、粘贴保留格式、图片粘贴、拖入文件、历史 ↑ | 五家 | [untodo] | [cv] |
| UI-10 | 快捷键 | 可配置；冲突检测；`/help` 可查；Vim 模式（可选） | opencode keybinds | [untodo] | [cv] |
| UI-11 | 主题 | 亮/暗/自定义；对比度达标；不因主题丢失颜色语义 | opencode themes | [untodo] | [cv] |
| UI-12 | 通知 | 完成/需审批时桌面通知、终端标题、声音；可关 | codex notify | [untodo] | [cv] |
| UI-13 | 会话切换 | 列表+搜索+预览；切换不丢未发送输入 | 五家 | [untodo] | [cv] |
| UI-14 | 回看与搜索 | 上滚不打断；搜索历史；跳转到工具结果 | 需自建 | [untodo] | |
| UI-15 | 复制/导出 | 单条复制、整段复制、导出 md；代码块一键复制 | 需自建 | [untodo] | |
| UI-16 | Web GUI | 本地端口；与 TUI 共享会话；鉴权（token）；只监听本地 | dsh web、opencode web | [untodo] | [cv] |
| UI-17 | IDE 集成 | VS Code/JetBrains/Zed；选区上下文；diff 在编辑器内 | opencode ACP、codex 扩展 | [untodo] | [cv] |
| UI-18 | 远程形态 | SSH/tmux/termux/移动浏览器；断线重连续传 | pi termux/tmux | [untodo] | [cv] |
| UI-19 | 无头友好 | `NO_COLOR`；纯文本输出；进度条在非 TTY 关闭 | 通用 | [untodo] | [cv] |
| UI-20 | 可访问性 | 屏幕阅读器可读；键盘全覆盖；对比度；不依赖颜色单独传达状态 | 需自建 | [untodo] | |
| UI-21 | 多语言 | UI 文案可本地化；模型输出语言可设 | 需自建 | [untodo] | [cv] |
| UI-22 | 首次体验 | 空状态给示例命令；错误给下一步动作 | 需自建 | [untodo] | [cv] |

## 12 PST ｜持久化与配置

| 编号 | 功能点 | 算"有"的验收口径 | 参考实现 | 状态 | cv |
|---|---|---|---|---|---|
| PST-01 | 配置层级 | 默认值 < 全局 < 项目 < 环境变量 < CLI 参数；优先级可解释 | codex／opencode | [untodo] | [cv] |
| PST-02 | 配置格式 | 单一主格式（toml/jsonc）；带 schema；注释保留（jsonc） | codex toml、opencode jsonc | [untodo] | [cv] |
| PST-03 | 生效值查看 | `--debug-config` 打印最终合并结果与每项来源 | codex | [untodo] | [cv] |
| PST-04 | 热重载 | 改配置不重启（或明确提示需重启）；会话不中断 | 需自建 | [untodo] | |
| PST-05 | 会话存储 | 追加写 jsonl 或 sqlite；崩溃可恢复；写入 fsync 策略明确 | codex rollout、pi jsonl | [untodo] | [cv] |
| PST-06 | 原子与锁 | 写入用临时文件+rename；多进程访问有锁；并发追加不交错 | 需自建 | [untodo] | [cv] |
| PST-07 | 索引 | 会话列表/搜索有索引；大量会话下仍快 | 需自建 | [untodo] | [cv] |
| PST-08 | 附件存储 | 按内容哈希存放；去重；会话引用；清理策略 | 需自建 | [untodo] | [cv] |
| PST-09 | 迁移 | 格式升级自动迁移；迁移前备份；失败可回退 | 需自建 | [untodo] | [cv] |
| PST-10 | 路径约定 | 全局目录、项目目录、XDG/Windows 规范；路径可配 | `~/.dsh`、`~/.codex`、`.opencode` | [untodo] | [cv] |
| PST-11 | 凭据 | 系统钥匙串优先；文件则 0600；不写入项目目录 | codex auth.json、dsh credentials | [untodo] | [cv] |
| PST-12 | 缓存目录 | 模型/工具/索引缓存分离；可清；不无限增长 | 需自建 | [untodo] | |
| PST-13 | 备份/导入导出 | 一键导出配置+会话；换机恢复 | 需自建 | [untodo] | |
| PST-14 | 数据删除 | 删除单会话/全部；附件同步删；删除有确认 | 需自建 | [untodo] | |
| PST-15 | 初始化 | `init` 生成配置骨架与 AGENTS.md；不覆盖已有 | codex `/init` | [untodo] | [cv] |
| PST-16 | 配置错误处理 | 语法错给行列；未知键警告；不静默忽略 | 需自建 | [untodo] | |

## 13 OBS ｜可观测性与成本

| 编号 | 功能点 | 算"有"的验收口径 | 参考实现 | 状态 | cv |
|---|---|---|---|---|---|
| OBS-01 | 结构化日志 | JSON 行；级别；轮转；默认脱敏 | 需自建 | [untodo] | [cv] |
| OBS-02 | trace | 每轮一个 span，每工具一个子 span；含耗时与 token | 需自建 | [untodo] | [cv] |
| OBS-03 | 用量统计 | 会话/日/模型维度 token 与成本；`/stats` 可看 | opencode stats | [untodo] | [cv] |
| OBS-04 | 性能指标 | TTFT、输出 tok/s、工具 P50/P95、压缩耗时 | 需自建 | [untodo] | |
| OBS-05 | 调试入口 | `/status`、`/debug`、导出最近请求、查看生效配置 | codex `/status` | [untodo] | [cv] |
| OBS-06 | 错误上报 | 可选；去标识；先预览再发 | 需自建 | [untodo] | |
| OBS-07 | 遥测开关 | 默认关或首启询问；可完全关闭；文档写明收集项 | 需自建 | [untodo] | [cv] |
| OBS-08 | 会话回放 | 按 transcript 重放 UI（不重放副作用）；用于排障与演示 | 需自建 | [untodo] | [cv] |
| OBS-09 | 告警 | 预算超限、异常重试率、工具失败率 | 需自建 | [untodo] | |
| OBS-10 | 隐私 | 日志不含密钥/提示词全文（可配）；路径可脱敏 | 需自建 | [untodo] | |
| OBS-11 | 诊断包 | 一键收集版本/配置/日志（脱敏）供支持 | 需自建 | [untodo] | |
| OBS-12 | 环境快照 | 记录 OS、shell、node/python、终端、locale | 需自建 | [untodo] | |

## 14 EVAL ｜评估与测试

| 编号 | 功能点 | 算"有"的验收口径 | 参考实现 | 状态 | cv |
|---|---|---|---|---|---|
| EVAL-01 | 固定任务集 | 仓库级 fixtures：输入仓库+任务+验收脚本 | 需自建 | [untodo] | |
| EVAL-02 | 录制回放 | 录制模型响应，离线回放，测试确定性 | 需自建 | [untodo] | |
| EVAL-03 | 断言 | 文件内容、测试通过、工具调用序列、退出码、成本上限 | 需自建 | [untodo] | |
| EVAL-04 | 基准 | 接 SWE-bench/Terminal-Bench 类；报告可复现 | 业界基准 | [untodo] | |
| EVAL-05 | 回归门禁 | CI 跑核心用例；跌破阈值阻断合并 | 需自建 | [untodo] | |
| EVAL-06 | 人工评审 | 抽样评分表：正确性/最小改动/可读性/是否跑测试 | 需自建 | [untodo] | |
| EVAL-07 | 模型对比 | A/B 同任务不同模型；同 prompt 同工具 | 需自建 | [untodo] | |
| EVAL-08 | 成本时延 | 每任务 token/美元/分钟；与质量一起看 | 需自建 | [untodo] | |
| EVAL-09 | 失败归档 | 失败样本入库并分类（理解错/工具错/环境错/上限） | 需自建 | [untodo] | |
| EVAL-10 | 数据合规 | 评测数据脱敏；不把用户会话直接当评测集 | 需自建 | [untodo] | |

## 15 OPS ｜交付与运维

| 编号 | 功能点 | 算"有"的验收口径 | 参考实现 | 状态 | cv |
|---|---|---|---|---|---|
| OPS-01 | 打包 | 单文件/asar/容器镜像；资源内置；离线可用 | dsh Electron asar | [untodo] | [cv] |
| OPS-02 | 自动更新 | 更新通道（stable/beta）；差量或全量；失败可回滚；可关闭 | dsh app-update、codex | [untodo] | [cv] |
| OPS-03 | 版本语义 | semver；changelog 含破坏性变更；`--version` 可脚本解析 | 通用 | [untodo] | [cv] |
| OPS-04 | CI/CD | 构建、测试、签名、发布自动化；产物可复现 | 需自建 | [untodo] | |
| OPS-05 | 团队能力 | SSO、成员/角色、预算、用量导出、策略下发 | opencode console | [untodo] | [cv] |
| OPS-06 | 云任务 | 任务提交到云端跑、产出 PR；本地/云端一致的工具集 | codex cloud | [untodo] | [cv] |
| OPS-07 | 托管沙箱 | 远程执行环境；凭据不下发到本地 | 需自建 | [untodo] | |
| OPS-08 | 多租户隔离 | 会话/文件/密钥按用户隔离；越权不可达 | 需自建 | [untodo] | |
| OPS-09 | 许可合规 | 许可证、第三方 notices、导出管制提示 | 通用 | [untodo] | |
| OPS-10 | 供应链 | 依赖锁定、SBOM、产物签名、可追溯 | 需自建 | [untodo] | |
| OPS-11 | 文档 | Quickstart 10 分钟内跑通；配置参考；故障排查；升级说明 | 五家 | [untodo] | |
| OPS-12 | 反馈通道 | 内置 issue 模板/诊断包；版本与日志自动附带 | 需自建 | [untodo] | [cv] |
| OPS-13 | 灰度 | 特性开关；按用户/版本放量；可紧急关 | 需自建 | [untodo] | |
| OPS-14 | 数据驻留 | 说明数据存哪、传哪、留多久；企业可关遥测 | 需自建 | [untodo] | |

## 16 X ｜跨切面

| 编号 | 功能点 | 算"有"的验收口径 | 参考实现 | 状态 | cv |
|---|---|---|---|---|---|
| X-01 | 国际化 | UI 可切语言；日期/数字本地化；不把英文当唯一 | 需自建 | [untodo] | [cv] |
| X-02 | 编码与时区 | UTF-8 全链路；时区显式（含夏令时）；时间戳带偏移 | 需自建 | [untodo] | [cv] |
| X-03 | 路径兼容 | Windows 长路径、空格、中文、盘符；大小写不敏感文件系统 | dsh Windows 实测 | [untodo] | [cv] |
| X-04 | 弱网/离线 | 超时与重试；离线时明确"需要网络"；不无限转圈 | 需自建 | [untodo] | |
| X-05 | 企业网络 | 代理、自签 CA、私有 registry；配置可下发 | 需自建 | [untodo] | [cv] |
| X-06 | 性能预算 | 启动、首 token、滚动帧率、内存上限；有基准测试 | 需自建 | [untodo] | |
| X-07 | 可访问性 | 键盘全操作；屏幕阅读；对比度；动效可关 | 需自建 | [untodo] | |
| X-08 | 安全默认 | 默认最小权限；默认不联网；默认不自动执行破坏性命令 | codex／dsh | [untodo] | [cv] |
| X-09 | 可测试性 | provider/时钟/文件系统可注入；有 fake 实现 | 需自建 | [untodo] | |
| X-10 | 兼容承诺 | 弃用策略；旧配置可读；破坏性变更给迁移脚本 | 需自建 | [untodo] | [cv] |

---

## 17 横向对照矩阵

图例：`✓` 原生具备 ／ `~` 部分具备或需插件 ／ `✗` 未提供 ／ `?` 文档未写明或未实测。
对照对象：**C**=Codex CLI，**D**=DSH（本机 2026-11），**O**=opencode v2，**P**=Pi，**CC**=Claude Code，**H**=Hermes（源码 0.19.0）。

| 能力 | C | D | O | P | CC | H | 备注 |
|---|---|---|---|---|---|---|---|
| 交互 TUI | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | |
| 非交互 exec | ✓ | ? | ✓ | ✓ | ✓ | ✓ | D 以 Web GUI 为主，headless 出口需确认 |
| JSON 事件流 | ✓ | ? | ✓ | ✓ | ✓ | ~ | H 的 TUI 走 JSON-RPC |
| 会话 resume | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | |
| 会话分叉/树 | ✓ | ? | ~ | ✓ | ✓ | ~ | P 原生树；CC fork 默认开；H 靠 undo/retry |
| 手动+自动压缩 | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | |
| 指令文件分层 | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | CC 另有 `.claude/rules` |
| 技能渐进披露 | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | |
| 计划模式 | ~ | ✓ | ✓ | ✗ | ✓ | ✓ | H `/plan` |
| 子代理 | ~ | ✓ | ✓ | ~ | ✓ | ✓ | P 靠扩展 |
| 并行子代理 | ? | ✓ | ~ | ✗ | ✓ | ✓ | H 异步委派 |
| 工作流脚本编排 | ✗ | ✓ | ✗ | ✗ | ✓ | ~ | D/CC 各有实现；H 是脚本内调工具 |
| 持久目标/自动续跑 | ✗ | ✓ | ✗ | ✗ | ✓ | ✓ | CC `/goal`；H `/subgoal` |
| 定时任务 | ✗ | ✓ | ✗ | ✗ | ✓ | ✓ | H cron 可投递到平台 |
| MCP 客户端 | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | |
| MCP 服务端 | ✓ | ? | ? | ? | ~ | ✗ | |
| 插件/钩子 | ~ | ✓ | ✓ | ✓ | ✓ | ✓ | |
| 文件系统沙箱 | ✓ | ✓ | ✗ | ✗ | ✓ | ~ | H 走容器隔离 |
| 网络策略 | ✓ | ✓ | ~ | ✗ | ✓ | ~ | |
| 权限规则引擎 | ✓ | ✓ | ✓ | ~ | ✓ | ✓ | H 审批分级 + 来源 |
| 审批交互 | ✓ | ✓ | ✓ | ✗ | ✓ | ✓ | |
| LSP 诊断回灌 | ✗ | ✗ | ✓ | ✗ | ~ | ✗ | |
| 快照/undo/redo | ✓ | ? | ✓ | ? | ✓ | ✓ | H checkpoint 管理器 |
| 会话分享 | ~ | ✗ | ✓ | ✓ | ✓ | ✗ | |
| Web GUI | ~ | ✓ | ✓ | ✗ | ✓ | ✓ | H 有 dashboard |
| IDE/ACP | ✓ | ✗ | ✓ | ~ | ✓ | ✓ | H 有 ACP adapter |
| 公开 SDK | ✓ | ? | ✓ | ✓ | ✓ | ~ | H 是 Python 包 + API server |
| 本地模型 | ✓ | ? | ✓ | ✓ | ✗ | ✓ | |
| 图片输入 | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | |
| 成本统计 | ✓ | ? | ✓ | ✓ | ✓ | ✓ | H `/usage` |
| 团队/企业控制面 | ✓ | ✗ | ✓ | ✗ | ✓ | ~ | H 有 managed scope/profiles |
| 云任务 | ✓ | ✗ | ~ | ✗ | ✓ | ~ | H 靠 Modal/Daytona 后端 |
| 容器化运行 | ~ | ✗ | ~ | ✓ | ✓ | ✓ | |
| 跨会话记忆 | ✗ | ~ | ~ | ✗ | ✓ | ✓ | H 记忆+用户模型 |
| 缓存预热 warming | ✗ | ✗ | ✓ | ✗ | ✗ | ✗ | |
| 脚本化工具调用 codemode | ✗ | ✗ | ✗ | ✓ | ✗ | ✓ | H `execute_code` 走 RPC |
| 会话内换模型 | ✓ | ? | ✓ | ✓ | ✓ | ✓ | |
| 自动更新 | ✓ | ✓ | ✓ | ~ | ✓ | ✓ | H 自带 pm 管运行时 |
| 跨会话消息 | ✗ | ✗ | ✗ | ✗ | ✓ | ~ | H 靠 A2A/平台间延续 |
| 多会话管理台 | ✗ | ~ | ~ | ✗ | ✓ | ~ | CC agent view；H 桌面/看板 |
| 代理团队 | ✗ | ~ | ✗ | ✗ | ✓ | ✓ | H 看板 swarm |
| 通道（外部事件注入） | ✗ | ✗ | ✗ | ✗ | ✓ | ~ | H webhook 入口 |
| 浏览器/桌面控制 | ? | ✗ | ✗ | ✗ | ✓ | ✓ | H 浏览器 CDP + computer_use |
| 语音听写 | ✗ | ~ | ✗ | ✗ | ✓ | ✓ | H 语音消息转写 + TTS |
| 无障碍/屏幕阅读器 | ✗ | ✗ | ✗ | ✗ | ✓ | ✗ | |
| 制品发布（可交互页面） | ✗ | ~ | ✗ | ✗ | ✓ | ✗ | |
| 插件评估 | ✗ | ✗ | ✗ | ✗ | ✓ | ✗ | |
| 多平台消息网关 | ✗ | ✗ | ✗ | ✗ | ✗ | ✓ | H 27 个平台适配，一个进程 |
| 多 profile 隔离 | ✗ | ✗ | ✗ | ✗ | ~ | ✓ | H 单进程多 profile |
| 从其他 agent 迁移 | ✗ | ✗ | ✗ | ✗ | ✗ | ✓ | H `import-agent`（OpenClaw/CC/Codex/Cursor） |
| 服务门控工具 | ✗ | ~ | ✗ | ✗ | ✗ | ✓ | 按凭证/可达性决定工具是否出现 |
| 模型池/统一工具网关 | ✗ | ✗ | ✓ | ✗ | ~ | ✓ | H Nous Portal；O OpenCode Zen |
| 轨迹采集/训练数据 | ✗ | ✗ | ✗ | ✗ | ✗ | ✓ | H 批量轨迹 + 压缩 |
| 技能自生长 | ✗ | ~ | ✗ | ~ | ~ | ✓ | H curator 自动起草/修订 |
| 用户模型 | ✗ | ~ | ✗ | ✗ | ✓ | ✓ | CC auto memory 偏项目；H 偏用户 |
| 看板式协作 | ✗ | ✗ | ✗ | ✗ | ✗ | ✓ | H kanban swarm |
| 浏览器凭证保险库 | ✗ | ✗ | ✗ | ✗ | ~ | ✓ | H browser_vault |

> 结论：**没有一家全有**。C 强在沙箱/云/企业；D 强在编排（goal/workflow/schedule/subagent）与上下文治理；O 强在 LSP/快照/分享/控制面/协议化；P 强在最小内核/扩展/树状会话；CC 强在"代理间协作 + 跨端连续性"；H 强在"多平台常驻 + 自生长技能 + 看板协作"。做自己的 harness 时，按这张表挑"必须有"和"可以借"。

---

## 18 优先级与最小可用集

### P0（缺了就不是 harness，约 45 项）

- 入口：ENT-01/02/03/05/06/07、SES-01/02/03/04、CTX-01/02/03/10/11、MDL-01/02/04/05/08/09/12、TOL-01/02/03/05/09/10/11/13/14/15、EXE-01/05/13/14、PER-01/04/06、EDT-01/02/03、ORC-01/02/10、PST-01/05、UI-01/03/05/07。
- 判据：能在陌生仓库里读→改→跑测试→报告；能中断；崩溃后可恢复；越权会问。

### P1（决定好不好用，约 35 项）

- 压缩与预算（CTX-09/12/13/16）、子代理与计划（ORC-03/04/06）、MCP 与技能（EXT-04/05）、LSP/formatter/快照（EDT-04/06/07）、成本与状态（OBS-03/05）、配置层级（PST-02/03）、远程/IDE（UI-16/17）。

### P2（差异化/规模化）

- 工作流脚本、目标、定时、warming、codemode、团队控制面、云任务、评测体系（EVAL 全项）、多租户。

### 最小可用 harness（MVP-0，一天能跑通的那种）

1. 单二进制 + TUI + `--print`（ENT-01/02/03）
2. 会话 jsonl 落盘 + resume（SES-01/02/03/04）
3. 系统提示含 cwd/OS/日期/AGENTS.md（CTX-01/02/03）
4. 一家 provider 流式 + 工具调用（MDL-01/02/04/05）
5. 六个工具：read / write / edit / grep / glob / shell（TOL-09~15）
6. 工具结果截断到磁盘（CTX-10）
7. 危险命令审批 + 只读沙箱（PER-01/04/06、EXE-05）
8. Ctrl-C 取消、退出码正确（ENT-06/07）
9. 手动 `/compact`（SES-09）
10. diff 展示（EDT-01）

---

## 19 最容易漏的 12 个点

1. **工具结果截断后的可展开**：截了却不给回读手段，模型会反复重跑同一命令。
2. **压缩摘要的可执行性**：只写"继续任务"，恢复后模型不知道改到哪、下一步是什么。
3. **审批拒绝的语义**：拒绝要作为工具错误回给模型并给替代路径，否则它会重试同一条。
4. **子代理的结果验收**：父代理直接转述子代理结论，等于把幻觉放大一层。
5. **沙箱不可用时的默认值**：悄悄降级成全权限，是最常见的安全事故。
6. **会话恢复重放副作用**：把"上次执行过的命令"再执行一遍，会产生重复写入/重复发请求。
7. **并发写同一文件**：多代理/多会话同时改，最后写入者赢，diff 全乱。
8. **密钥进上下文**：`env` 全量注入 shell，模型一 `env` 就拿到全部密钥。
9. **Windows 路径与编码**：反斜杠转义、GBK 输出、长路径，跨平台第一道坎。
10. **缓存前缀被时间戳污染**：每轮都变的前缀让 prompt cache 全失效，成本翻倍。
11. **无 TTY 时仍等待交互**：CI 里挂死，表现为"跑不完"。
12. **成本/轮数无上限**：一个死循环烧掉整月预算。

---

## 19.5 附录 A ｜第二轮审计补遗

第一轮按域铺完后，又拿"出事时会不会崩"这条线重扫了一遍，补 14 项。编号各自续在原域后面。

| 编号 | 功能点 | 算"有"的验收口径 | 参考实现 | 状态 | cv |
|---|---|---|---|---|---|
| ENT-21 | 机器可解析的状态出口 | `version/status/config` 均支持 `--json`；字段稳定、有版本 | codex `--version` | [untodo] | [cv] |
| SES-24 | 会话写锁 | 同一会话同时只允许一个写者；第二个进程只读或明确报错，不交错写 | 需自建 | [untodo] | |
| CTX-25 | 提示词版本化 | 系统提示有版本号；改动可灰度、可回滚；会话记录用的哪版 | 需自建 | [untodo] | |
| MDL-23 | 账户与额度 | 显示套餐/剩余额度/限流窗口；耗尽时给切换方案而非空转重试 | codex 用量、opencode console | [untodo] | [cv] |
| TOL-33 | 非法工具调用 | 未知工具名或参数不合法：回结构化错误+当前可用工具清单，不崩溃、不静默 | 五家 | [untodo] | [cv] |
| TOL-34 | 半截参数 | 流式参数中断时丢弃该次调用并重试，绝不执行残缺参数 | 需自建 | [untodo] | |
| EXE-25 | 输出脱敏 | 命令输出命中密钥/token 模式先打码再进上下文；原文仅本地可查 | 需自建 | [untodo] | |
| EXE-26 | 破坏性命令防重放 | 同一轮内相同破坏性命令不自动重跑；重跑需新理由 | 需自建 | [untodo] | |
| EDT-18 | 多文件事务 | 一次改多个文件，中途失败可整体回滚；不留半改状态 | 需自建 | [untodo] | |
| ORC-23 | 预算熔断 | 单会话/单任务成本上限；达限暂停并询问；不静默继续烧 | 需自建 | [untodo] | |
| ORC-24 | 人工接管 | 任意时刻可 pause/resume；暂停时保持状态、不丢工具结果 | dsh goal 暂停 | [untodo] | [cv] |
| UI-23 | 终端宽度 | 中文/emoji 宽度算对；表格不塌；窄屏降级为单列 | 需自建 | [untodo] | |
| PST-17 | 配置来源追踪 | 每个生效值能回答"来自哪个文件哪一行"；冲突可见 | 需自建 | [untodo] | |
| EVAL-11 | 提示回归 | 系统提示/工具描述改动用固定用例回归，防"改一句坏一片" | 需自建 | [untodo] | |

---

## 19.6 附录 B ｜第三轮：Claude Code 带来的补遗

CC 的文档翻完，发现第一版清单漏了一整类东西：**会话与代理之间的协作**，以及**同一会话跨设备的连续性**。补 32 项，编号沿用原域。

| 编号 | 功能点 | 算"有"的验收口径 | 参考实现 | 状态 | cv |
|---|---|---|---|---|---|
| CTX-26 | 自动记忆 | 会话中自动积累项目知识，后续会话按需加载；可查看、可删、可关 | CC auto memory | [untodo] | |
| CTX-27 | 输出风格 | 角色/语气/格式的预设，可按会话切换，可自定义 | CC output styles | [untodo] | |
| CTX-28 | 规则分域 | 规则按目录/主题拆成多个文件，按需注入，不挤在一个大文件里 | CC `.claude/rules` | [untodo] | |
| SES-25 | 跨会话通信 | 能列出本机其他会话并互发消息；跨机器/云端也可达 | CC cross-session messaging | [untodo] | |
| SES-26 | 会话回顾 | 隔一段时间回到会话，自动生成"上次到哪、下一步"摘要 | CC recap | [untodo] | |
| SES-27 | PR 关联恢复 | 用 PR 链接找回创建它的会话并继续 | CC `--from-pr` | [untodo] | |
| ORC-25 | 多会话管理台 | 一屏看到所有会话状态、谁在等输入，可切换/接管 | CC agent view | [untodo] | |
| ORC-26 | 代理团队 | 多实例共享任务、互发消息、集中管理，而不是父代理一次性扇出 | CC agent teams；D experimental-agent-team | [untodo] | |
| ORC-28 | 云项目并行会话 | 一组相关任务拆成并行云会话，共享仓库、指令与记忆 | CC projects | [untodo] | |
| EXT-21 | 通道 | 外部事件（CI、聊天、监控）经 MCP 推进运行中的会话，而不是等用户输入 | CC channels | [untodo] | |
| EXT-22 | 插件评估 | 给插件写 eval 用例，和 no-plugin 基线对比，CI 卡分数线 | CC plugin eval | [untodo] | |
| EXT-23 | 界面扩展 | 扩展能加面板/按钮/命令，能观察或改写工具调用与事件 | CC mods；D client 插件 + HMR | [untodo] | |
| EXT-25 | 制品发布 | 会话产出发布成可交互页面，可私有/组织内/公开，可撤销 | CC artifacts；D present/deliverables | [untodo] | |
| TOL-35 | 浏览器控制 | 连本机 Chrome：操作页面、读 console、填表、抓数据 | CC Chrome | [untodo] | |
| TOL-36 | 桌面控制 | 操作 GUI：开应用、点击、输入、看屏幕 | CC computer use | [untodo] | |
| PER-16 | 自动模式 | 分类器判断风险，低风险自动放行，高风险仍问；放行有记录 | CC auto mode | [untodo] | |
| PER-17 | 硬拒绝 | 无条件阻止某类动作，连"总是允许"也不能覆盖 | CC hard deny | [untodo] | |
| UI-24 | 屏幕阅读器 | 屏幕阅读器模式、减少动效、色盲友好主题 | CC accessibility | [untodo] | |
| UI-25 | 语音听写 | 按住或点击说话，转成 prompt | CC voice dictation；D experimental-voice-input | [untodo] | |
| UI-26 | 桌面客户端 | 并行会话、可拖拽面板、内置终端与编辑器、可视化 diff | CC desktop | [untodo] | |
| UI-27 | 移动端与远程控制 | 手机看进度、审批、接管；需要时推送提醒 | CC mobile／remote control | [untodo] | |
| UI-28 | 跨项目历史搜索 | 一个快捷键搜所有项目的历史输入与命令 | CC Ctrl+R | [untodo] | |
| OPS-15 | CI 集成 | GitHub Actions / GitLab CI 里跑，响应 @ 提及、把 issue 变 PR | CC GitHub Actions／GitLab | [untodo] | |
| OPS-16 | 聊天工具集成 | 在 Slack 里派活、收结果 | CC Slack／Claude Tag | [untodo] | |
| OPS-17 | 云端例程 | 定时或事件触发的云端任务，不占本机、不依赖终端开着 | CC routines | [untodo] | |
| OPS-18 | 企业托管设置 | 组织统一下发并锁定配置与版本范围，用户不能改 | CC managed settings | [untodo] | |
| OPS-19 | 代码托管平台集成 | GitHub App／PR 内联审查、`@claude review`、修 PR | CC Code Review | [untodo] | |
| EVAL-12 | 代码审查代理 | 本地 `/code-review` 找 bug 并给修复，可指向 PR 或路径 | CC `/code-review`；D experimental-auto-review | [untodo] | |
| EVAL-13 | 多代理深度审查 | 云端多代理找 bug + 交叉验证后再报，降低误报 | CC ultrareview | [untodo] | |
| EVAL-14 | 安全扫描 | 写码时自查漏洞，或整库扫描并把发现变成补丁 | CC security-guidance／Claude Security | [untodo] | |
| PST-18 | 项目状态清理 | 按项目清理本地状态，不留垃圾 | CC project purge | [untodo] | |
| MDL-24 | 快速模式/推理档位 | 快速模式与 effort 档位（含 xhigh），按任务选，成本可见 | CC fast mode／effort | [untodo] | |

**这一轮真正补上的认知**：代理之间的"横向通信"（会话互发消息、团队、管理台、通道）不是锦上添花——它决定了长任务能不能从"一个代理死磕"变成"几个代理分工再汇总"。第一版把子代理写成了父子树，漏了同级协作。

## 19.7 附录 C ｜Hermes 补遗（源码级）

Hermes Agent 是 MIT 开源的 Python harness（PyPI `hermes-agent` 0.19.0，wheel 10 MB，959 个文件，纯 Python，无混淆）。本轮直接读源码抽能力，补 27 项。

| 编号 | 功能点 | 算"有"的验收口径 | 参考实现 | 状态 | cv |
|---|---|---|---|---|---|
| CTX-29 | 用户模型 | 跨会话累积"你是谁、偏好什么"，能主动提问澄清，画像可查看可删 | Hermes `plugins/memory`、Honcho dialectic、`/journey` | [untodo] | [cv] |
| CTX-30 | 缓存不变量 | 会话中途不改系统提示/工具集/记忆注入；会破坏前缀的改动延到下一会话，可 `--now` 强制 | Hermes AGENTS.md 头号不变量 | [untodo] | [cv] |
| SES-28 | 跨平台会话连续性 | 同一条会话在 CLI 与 Telegram/Slack 之间接续，不丢上下文 | Hermes gateway session/continuity | [untodo] | [cv] |
| SES-29 | 检查点保留与修剪 | 检查点有创建、保留期、容量上限、修剪；不是无限增长 | Hermes `checkpoint_manager` / `checkpoint_pruning` | [untodo] | [cv] |
| ORC-29 | 看板式协作 | 任务以看板卡片流转：创建/认领/阻塞/请求评审/请求修改/心跳/附件 | Hermes kanban 工具组（12 个工具） | [untodo] | [cv] |
| ORC-30 | 异步委派恢复 | 子代理后台跑；进程重启后能恢复未完成的委派并给恢复提示 | Hermes `async_delegation*` | [untodo] | [cv] |
| ORC-31 | 子代理独立配置 | 每个子代理可单独选 provider/model/限额，而不是继承父会话 | Hermes Desktop Settings → Subagents | [untodo] | [cv] |
| ORC-32 | 子目标 | 主目标之外可挂子目标，各自有完成条件 | Hermes `/subgoal`、gateway `run_goals` | [untodo] | [cv] |
| EXT-26 | 技能自生长 | 复杂任务后自动起草技能；使用中自我修订；符合 agentskills.io 标准 | Hermes curator、Skills Hub | [untodo] | [cv] |
| EXT-27 | 迁移导入 | 从 OpenClaw/Claude Code/Codex/Cursor 导入设置、记忆、技能、白名单；先预览再执行 | Hermes `import-agent`、agent-importers 插件 | [untodo] | [cv] |
| EXT-28 | A2A 协议 | 以 agent-to-agent 协议接入别的代理，而不只是 MCP 工具 | Hermes `plugins/platforms/a2a` | [untodo] | [cv] |
| EXT-29 | 能力包分发 | 把技能/插件/配置打成可分发单元，带版本与依赖 | Hermes bundles/blueprints | [untodo] | [cv] |
| TOL-37 | 脚本内调工具 | 在受限脚本里用 RPC 调工具，多步管线零上下文成本 | Hermes `execute_code` + `code_execution_rpc` | [untodo] | [cv] |
| TOL-38 | 媒体生成 | 图像生成、视频生成/编辑、TTS 作为工具；有 provider 与配额 | Hermes `image_generate`/`video_generate`/`text_to_speech` | [untodo] | [cv] |
| TOL-39 | 服务门控工具 | 工具按"凭证是否配好、服务是否可达"决定是否出现，而不是永远占 schema | Hermes `check_fn`、service-gated tools | [untodo] | [cv] |
| EXE-27 | 多终端后端 | local/Docker/SSH/Modal/Daytona/Vercel/Singularity 可切换，无服务器可休眠 | Hermes six backends + plugin backends | [untodo] | [cv] |
| EXE-28 | 进程注册表 | 后台进程统一登记：启动、读日志、等待、终止、回收，跨轮可查 | Hermes `process_manage`、`process_registry` | [untodo] | [cv] |
| UI-29 | 消息网关 | 一个进程接 20+ 平台（TG/Discord/Slack/WhatsApp/Signal/Matrix/飞书/企微…），共享同一代理 | Hermes `plugins/platforms`（27 个适配） | [untodo] | [cv] |
| UI-30 | 入站语音转写 | 语音消息先转文字再进会话，转写失败有降级 | Hermes `run_inbound_transcription` | [untodo] | [cv] |
| UI-31 | 三形态共享内核 | TUI、Electron 桌面、Web dashboard 用同一 agent core 与同一会话 | Hermes `ui-tui`/`apps/desktop`/`web` | [untodo] | [cv] |
| UI-32 | 皮肤与人格 | 主题皮肤与人格设定可切换，且不破坏提示缓存 | Hermes `/skin`、`/personality` | [untodo] | [cv] |
| OPS-20 | 定时结果投递 | cron 产出可投递到指定平台/会话，而不是只在本地打印 | Hermes cron delivery | [untodo] | [cv] |
| OPS-21 | 多 profile 单进程 | 一个进程服务多个 profile，状态、密钥、目录互相隔离 | Hermes profiles/multiplex、`get_hermes_home()` | [untodo] | [cv] |
| OPS-22 | 运行时自管理 | 自带依赖/解释器/工具链的自管理，锁版本、可回滚、更新不毁环境 | Hermes `pm/`、managed uv | [untodo] | [cv] |
| EVAL-15 | 轨迹采集与压缩 | 批量生成 agent 轨迹并压缩，供训练下一代工具调用模型 | Hermes batch trajectory / compression | [untodo] | [cv] |
| PER-18 | 审批分级 | 审批分档（floor/smart/yolo）并记录来源，能解释"是谁批的、依据哪条" | Hermes `approval_floors`/`approval_smart`/`approval_provenance` | [untodo] | [cv] |
| MDL-25 | 模型池与工具网关 | 300+ 模型任选；搜索/图像/TTS/云浏览器走统一网关计费，也可自带 key | Hermes Nous Portal Tool Gateway | [untodo] | [cv] |

**Hermes 真正给出的新东西**：三样。第一，**能力长在边缘**（"窄腰"内核 + 插件/技能），清单里"技能自生长"和"服务门控工具"都是这个结构的产物。第二，**一个代理住在多个聊天平台里**，会话连续，这比"Web GUI"更接近用户实际待的地方。第三，**看板式协作**——不是父子树，也不是团队广播，而是任务卡片的状态机。

---

## 20 状态说明

- 基线：**自己要做的 harness**。本轮 375 条全部 `[untodo]`；参考实现只用来回答“这条能不能直接抄”。
- `[cv]` 的判据：该条在 Codex／opencode／Pi／Hermes 的源码里能找到对应实现（可读、可迁移），或在 DSH 解包代码里能直接看到同等结构。只写在文档里、没有代码的不标。
- 统计（375 条）：全部 **[untodo]**（自己的 harness 一条没做）；其中 **[cv] 243 条**可迁移参考，其余 132 条需自研。

| 状态 | 含义 | 判据 |
|---|---|---|
| `[untodo]` | 还没有做 | 本轮全量：自己的 harness 尚未实现任何一条 |
| `[review]` | 待审核 | 已实现但未验收（本轮不用） |
| `[replan]` | 优化 | 已实现但按口径不够，需改（本轮不用） |
| `[ok]` | 完成 | 已实现且验收通过（本轮不用） |
| `[pass]` | 不做 | 明确排除（留给后续决策，本轮不用） |
| `[cv]` | 可迁移参考 | 右侧单列标记：有可直接阅读/迁移的开源实现（Codex/Apache、opencode、Pi、Hermes 源码） |

**局限**：`[cv]` 只说明"有代码可看"，不说明"抄来就能用"——许可证、依赖、运行时假设都可能挡路。Hermes 部分只读了源码未实测；Codex/CC 部分只有文档。

## 21 证据索引（DSH）

| 模块族 | 支撑的条目 | 说明 |
|---|---|---|
| `dsh-agent`／`agent-loop`／`agent-preset` | ORC-01/02、ENT-11 | 循环、预设、轮次控制 |
| `dsh-system-prompt`／`agent-instructions`／`time-context`／`persona` | CTX-01/02/03 | 提示组装、AGENTS.md、时间与环境 |
| `dsh-session`／`session-format-*`／`session-format-catalog`／v0→v4 | SES-01~04、SES-21、PST-09 | 会话格式与四段迁移 |
| `dsh-session-query-sqlite`／`experimental-session-search` | SES-16、PST-07 | 检索与索引 |
| `dsh-session-log-export`／`session-title*` | SES-13、SES-12 | 导出、标题生成 |
| `dsh-compaction*`／`command-compact`／`spill*`／`token-meter`／`output-retention` | SES-09/10、CTX-10/11/12、TOL-06 | 压缩、截断、预算 |
| `dsh-tool-fs`／`fs-observation-policy`／`atomic-write`／`workspace-changes` | TOL-09/10、EDT-01/02/03 | 读写、改前必读、原子写、diff |
| `dsh-tool-str-replace-editor`／`tool-fs-search` | TOL-11/13/14 | 精确编辑、glob/grep |
| `dsh-tool-bash`／`tool-pwsh`／`bash-sandbox`／`pwsh-sandbox`／`shell-env`／`subprocess`／`win32-process` | EXE-02/03/09 | 双 shell、环境、子进程治理 |
| `dsh-sandbox*`／`fs-sandbox`／`sandbox-windows-acl`／`sandbox-policy` | EXE-05/06/08 | 沙箱档位与平台实现 |
| `dsh-user-approval`／`authorization`／`permission-presets`／`scope`／`client-ui-approval` | PER-01~06 | 权限模型、预设、审批 UI |
| `dsh-jobs`／`tool-jobs` | TOL-16、ORC-20 | 后台作业 |
| `dsh-subagent*`／`tool-subagent-control`／`experimental-agent-team` | ORC-06/07/08 | 子代理与并行 |
| `dsh-workflow*`／`tool-workflow`／`ptc-runtime` | ORC-09、EXT-19 | 工作流与脚本化工具调用 |
| `dsh-goal*`／`goal-round-driver`／`tool-goal` | ORC-05/13/14/24 | 持久目标与续跑 |
| `dsh-schedule`／`tool-schedule` | ORC-12 | 定时 |
| `dsh-plan-mode`／`tool-todo` | ORC-03/04 | 计划模式与待办 |
| `dsh-skill*`／`tool-skill`／`skill-office` | EXT-04 | 技能体系 |
| `dsh-mcp-client`／`mcp-resources` | EXT-05/07 | MCP 客户端与治理 |
| `dsh-plugin-manager`／`plugin-market`／`host-plugin-inventory` | EXT-01/14 | 插件与市场 |
| `dsh-sdk-*`／`typert-protocol`／`api-gateway`／`client-connection` | EXT-08/09/10 | SDK、事件协议、RPC |
| `dsh-acp`／`acp-app` | EXT-11 | 编辑器协议 |
| `dsh-llm*`／`llm-pi-ai`／`llm-retry`／`credentials*`／`deepseek-account*` | MDL-01/02/08/23 | 多 provider、鉴权、重试、账户 |
| `dsh-tool-web`／`web-fetch-http`／`web-search-deepseek` | TOL-17/18 | 抓取与搜索 |
| `dsh-attachment`／`file-reference`／`session-reference` | CTX-09/21 | 附件与引用 |
| `dsh-web*`／`host-webserver`／`api-*-controller`／`client-ui-*` | UI-16、ENT-08 | Web GUI 与服务端 |
| `dsh-otel`／`session-telemetry`／`session-stats`／`experimental-inspector` | OBS-01/02/03/08 | 遥测、统计、回放 |
| `dsh-experimental-worktree`／`tool-worktree` | EDT-11 | worktree 隔离 |
| `dsh-home-paths`／`launch-environment`／`http-proxy`／`storage*` | PST-01~11、X-05 | 路径、环境、代理、存储 |
| **无对应模块** | EDT-06/07/08/10/16/18、EXT-06、EVAL-*、OPS-04~08/13/14、SES-07/14/15、UI-20 | LSP/formatter/git、MCP 服务端、评测、团队/云、会话树、分享、无障碍 |

---

## 22 Hermes 逆向记录

- 对象：`NousResearch/hermes-agent`，MIT，PyPI `hermes-agent==0.19.0`；wheel 10,144,439 字节，959 个条目，`py3-none-any`（纯 Python）。
- 解开后：`hermes_cli` 206 个 py、`agent` 156、`tools` 114、`plugins` 187、`gateway` 77、`tui_gateway` 15、`acp_adapter` 11、`cron` 11。
- 结论：**没有加壳、没有字节码混淆**，`unzip` 即源码。所谓"逆向"等于读码；GitHub 上的反编译工具在这一步用不上（这类工具适合闭源二进制，Hermes 不是）。真正花时间的是把 300+ 模块按能力归类，而不是脱壳。
- 证据面：`toolsets.py` 的核心工具清单（40+，含 browser/computer_use/kanban/cron 组）、`plugins/platforms/` 27 个平台适配、slash 命令字面量 30+、`gateway/run_*` 的投递/转写/心跳相位、`tools/checkpoint_*`、`cron/`、`pm/`。
- 局限：只读了 0.19.0 的源码与 README，**没有实际启动跑通**；运行时行为可能和代码结构有出入。

---

## 23 来源

- Codex CLI 文档：https://developers.openai.com/codex/cli/ ／ 仓库 `openai/codex` 的 `docs/`（config、sandbox、execpolicy、skills、slash_commands）
- opencode v2 文档索引：https://opencode.ai/v2/llms.txt （含 policies、permissions、warming、snapshots、compaction、tools、mcp-servers、agents、skills、ACP、SDK）
- Pi 文档：https://pi.dev/docs/latest （sessions、compaction、security、codemode、extensions、RPC、JSON、session-format）
- 本机 DSH：会话内工具面（约 40 个工具）、`~/.dsh`（sessions／storages／profiles／skills／attachments／dsh-hippo）、`app.asar` 模块（dsh／renderer／lib）
- Claude Code 文档：https://code.claude.com/docs/llms.txt （sessions、agents、agent-teams、workflows、channels、artifacts、sandboxing、checkpointing、plugins、accessibility）
- Hermes：https://github.com/NousResearch/hermes-agent （MIT）／ PyPI `hermes-agent==0.19.0`，wheel 已下载到 `tmp/hermes/`，源码解包在 `tmp/hermes/pkg/`
- 旁证：Shipyard Codex cheatsheet、opencode-primer、pi-mono 说明文（仅作交叉核对，未作为唯一依据）
