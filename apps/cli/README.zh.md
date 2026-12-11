# @new-harness/cli

[English](README.md) | 中文

## Summary

`new-harness chat` 是 harness 的终端入口。它挂载 `@new-harness/base`，按行读取输入，把消息交给 agent，打印 assistant/tool 事件，并把会话以 JSONL 持久化到 harness home。CLI 只是壳：组装在 `@new-harness/base`。

## Usage

```sh
npm run chat
npm run chat -- --resume        # 恢复最近会话
npm run chat -- --session my-session
npm run chat -- --cwd ./project --home ./.harness
npm run chat -- --profile coder
npm run chat -- coder           # 按 profile 里声明的 entry 启动
npm run chat -- coder --resume
npm run chat -- --profile coder --dump-profile
npm run chat -- --profile coder --dump-config
npm run chat -- --profile coder --dump-config-schema
npm run chat -- sessions --profile coder
npm run chat -- settings --profile coder
npm run chat -- sessions
npm run chat -- search hello
npm run chat -- export <id> --out session.md
npm run chat -- turns <id>
npm run chat -- usage <id>
npm run chat -- usage            # 最近更新的会话
npm run chat -- usage <id> --json
npm run chat -- trace <id>
npm run chat -- trace            # 最近更新的会话
npm run chat -- trace <id> --json
npm run chat -- replay <id>
npm run chat -- replay           # 最近更新的会话
npm run chat -- replay <id> --json
npm run chat -- eval run tests/fixtures
npm run chat -- eval run tests/fixtures --json
npm run chat -- fork <id> [--seq <seq>]
npm run chat -- plugins list --json
npm run chat -- plugins install ./my-plugin
npm run chat -- settings
npm run chat -- settings set model deepseek-chat
npm run chat -- providers
npm run chat -- providers --profile coder
npm run chat -- providers --json
npm run chat -- providers --refresh
npm run chat -- profile install ./bundle-hello --profile coder
npm run chat -- profile sync --profile coder
npm run chat -- profile list --profile coder
npm run chat -- profile remove @scope/bundle-x --profile coder
npm run chat -- attachments gc --profile coder
npm run chat -- up
npm run chat -- up --port 4190 --no-browser
npm run chat -- run "explain the build"
npm run chat -- run "explain the build" --json   # 每行一个 JSON 事件
npm run chat -- rpc --home .harness
npm run chat -- browser open https://example.com/
npm run chat -- browser open https://example.com/ --json
npm run chat -- browser shot https://example.com/ --out example.png
```

第一次真实对话前设置 `DEEPSEEK_API_KEY`。工作目录及其祖先的 `AGENTS.md` 会进入 system prompt。agent 可以读写文件，并在每次 shell 命令前询问。

### 起整套产品

`new-harness up`（本仓库里是 `npm run chat -- up`）在一条进程树里起整套产品，并在前台常驻：

- 读 `<home>/supervisor/supervisor.lock`：锁上记的进程还活着，说明控制面已经在这个 home 上跑，不重复起；否则为这个 home 起 `new-harness-supervisor up`；
- 在 `--port` 上起 `new-harness-web`，等两个入口都打印就绪行后打印地址，并用默认浏览器打开。

`--port` 上已经有服务在听时什么都不起，只打印/打开地址；只缺控制面时只起控制面。Ctrl+C / SIGTERM 停掉它起的入口：先给它们一段按信号收尾的时间，超时后按进程树强制结束（Windows 用 `taskkill /T /F`，supervisor 拉起的 hostd 一起收掉）。任一入口先退出时，`up` 停掉其余入口并以退出码 1 结束；树收不干净时同样报错并以 1 结束。

| 选项 | 含义 |
|---|---|
| `--port <n>` | web 壳端口，缺省 4173；`0` 由 web 挑一个空闲端口 |
| `--home <dir>` | supervisor 与 web 共用的 base home，缺省 `.harness` |
| `--control-port <n>` | 它起的 supervisor 的控制面端口，缺省 4178 |
| `--hostd-port <n>` | 该 supervisor 的 hostd 端口，缺省 4175；候选与 preview 端口由它派生 |
| `--no-browser` | 地址就绪后不打开浏览器 |
| `--model <name>` | 传给 web 的模型名 |

`up` 不构建、也不 bootstrap release artifact：home 里没有 `<home>/supervisor/state.json` 或 state 里没有 current 时，supervisor 直接失败并给出 `bootstrap` 命令。它也不读仓库根的 `env` 文件：网关变量来自它继承的进程环境。

### 机器可读的 run

`run --json` 一行写一个 JSON 对象，stdout 上没有别的输出（诊断走 stderr）；不带 `--json` 的 `run` 行为不变，仍打印最终正文。

| 事件 | 形状 |
|---|---|
| `delta` | `{ "type": "delta", "text": "…" }`——一段模型正文增量 |
| `tool` | 调用 `{ "type": "tool", "phase": "call", "callId", "name", "arguments" }`；结果 `{ "type": "tool", "phase": "result", "callId", "content", "isError" }` |
| `present` | `{ "type": "present", "ok": true, "by", "reason", "form", "blocks" }` 或 `{ "type": "present", "ok": false, "error" }` |
| `action` | `{ "type": "action", "ok": true, "action", "title", "args", "receipt"?, "result"?, "stateVersion"? }` 或 `{ "type": "action", "ok": false, "error" }` |
| `error` | `{ "type": "error", "message" }` |
| `done` | `{ "type": "done", "ok", "exitCode", "text", "sessionId"? }`——最终正文与退出状态 |

每轮都以 `done` 收尾；轮次失败时先写 `error`，`done` 带 `ok:false` 与 `exitCode:1`，进程也以 1 退出。只输出本轮写入的事件，`--resume` 不会把历史事件重放一遍。

### Profile 入口

`new-harness <profile>`（本仓库里是 `npm run chat -- <profile>`）先读 profile，再按它的 `entry` 启动；`chat` 是缺省。已知子命令优先于 profile 名，所以 `chat`、`run`、`sessions` 这些名字仍只能用 `--profile <name>` 选择：

| `entry` | 启动什么 | 透传的额外选项 |
|---|---|---|
| `chat`（缺省） | 终端 REPL，等同 `chat --profile <name>` | 全部 chat 选项 |
| `web` | `@new-harness/web` 的 `startWebHost()`；打印 URL 并保持运行到 SIGINT/SIGTERM | `--port <n>`、`--token <secret>`、`--yes`、`--model`、`--mode`、`--title` |
| `headless` | `@new-harness/headless` 的 `runOnce()`，剩余位置参数拼成一条 prompt，打印最终文本 | `--yes` |
| `sdk` | `@new-harness/sdk` 的 `createClient()` 加一行式 REPL：流式打印 delta，`/exit` 退出；stdin 不是 TTY 时直接退出 | — |
| `acp` | 什么都不起：以退出码 1 报 `profile entry "acp" is not available in this build` | — |

入口没消费的选项只由该入口自己解析；`new-harness <profile> --dump-profile`（以及 `--dump-config` / `--dump-config-schema`）先检查 profile 再退出，不启动任何入口。headless 没有位置参数时报 `headless entry needs a prompt`。Web 入口的数据根是 `<home>/profiles/<name>`，并继续监听 `profile.json` 做热重载，与 `new-harness-web --profile <name>` 一致。

CLI 在两次输入之间按 profile 变化重建 harness。REPL 启动时若 `profile.json` 存在，CLI 会监听它（去抖）；变化后在下一个提示符前用新行重建，沿用当前 session id，打印 `[profile reloaded] <name>  session <id>`，再释放旧 harness。重建失败打印 `profile: reload failed: …; keeping the current harness` 并继续用旧的。没有文件的 `default` profile 不监听。Web 宿主用同一套“先建新的、再放旧的”顺序，只是它立即替换。

profile 名与内建子命令重名（例如 `chat`）时子命令优先，CLI 会打印 `profile: profile "chat" is shadowed by the "chat" subcommand; use --profile chat to start that profile`。

REPL 内：

- `/exit`——退出；
- `/session`——打印当前会话 id；
- `/queue <text>`——轮次运行中排到当前轮之后（轮结束按序执行，source 记 `queue`）；没有轮在跑时直接作为普通消息发送；
- `/queue`——列出尚未执行的排队消息；
- `/steer <text>`——运行中注入当前轮的下一次请求（不新开轮，source 记 `steer`）；没有运行中的轮时明确提示改用 `/queue`；
- `/jobs`——列出本进程可见的后台任务（自己的 + 无主任务），带状态、输出字节数与 owner；
- `/job <id>`——读该任务模型游标之后的新输出（会推进游标），并打印结算说明；
- `/job kill <id>`——停止并等结算（原因 `cancelled by the user`）；
- `/help`——列出命令；
- `/plan`——进入计划（会话级状态，写进会话头；下一轮请求的系统提示词多一段计划策略，工具目录不变）；
- `/plan off`——退出计划；
- `/plan <message>`——进入计划并把 `<message>` 当普通消息发送；
- `Ctrl-C`——取消当前轮；在提示符处则退出。

计划激活时模型可以调用 `exit_plan` 提交计划：CLI 先打印计划原文，再问 `approve plan? [y/N]`。回答 `y` 退出计划并返回 `{"approved":true}`；回答其它内容会再问一行可选的反馈，计划保持、工具结果带反馈。拒绝或没有交互输入时 `exit_plan` 失败关闭。`/plan`、`/plan off` 与评审提示本身都不进模型历史。

REPL 的输入读取是按行排队的（不是 `rl.question` 一路读到底），所以管道/脚本一次写入多行（`/plan`、消息、`y`）也能按顺序被消费；这在写自动化脚本或端到端冒烟时用得到。轮次运行中依然会读输入：`/queue`、`/steer`、`/jobs`、`/job` 等立即处理，普通文本自动排队；只有会新开轮的命令（自定义命令、`/plan <message>`）会提示改用 `/queue`。

### 任务

`new-harness jobs [--session <id>] [--json]` 从会话记录里折叠 `job/start` / `job/end`，列出历史任务（id、kind、状态、退出码、起止时间）；只有 start 没有 end 的任务状态是 `unknown`——不完整历史，不推断完成或失败。`jobs output <id>` / `jobs kill <id>` 需要**活着的宿主进程**：独立 CLI 进程没有任务注册表，命令会明确报错并提示改用 chat REPL 的 `/job` 或 Web 任务页。
`new-harness tasks [<id>] [--session <id>] [--json]` 直接读 `<home>/tasks/tasks.jsonl`，打印持久任务列表（id、状态、kind、attempts、更新时间、标题）；给 id 时打印单个任务的完整历史（instruction、error、result、每次 attempt 的 job 与起止时间）；`--json` 输出数组或单个任务。它是只读的：独立进程没有活体 job 注册表，`task_start` / `task_retry` / `task_cancel` 留在模型工具与 `POST /api/tasks`。

### 分叉

`new-harness fork <id> --seq <seq>` 复制源会话到该 seq（含切点）的前缀，允许落在开放轮次中间；新会话的 header 带 `{ forkedFrom, inheritedEventCount }` 继承标记。省略 `--seq` 时复制到最后一个 `turn/end`。分叉只写新文件，不打开、不激活子会话。

### 插件

`new-harness plugins <list|install|remove|enable|disable|reload> [target] [--json]` 管理 `<home>/plugins/` 下的本地插件包（`plugin.json` 清单、依赖与工具权限）。命令只组装行、不打开会话：`install` 把本地目录复制到 `<home>/plugins/<name>` 并默认启用；`remove` 删除包目录（依赖方随后变 blocked）；`enable`/`disable` 写 `plugins.json.disabled`；`reload` 按依赖顺序重建全部插件。清单/依赖/权限错误会在列表里以 `failed`/`blocked` + 错误文本出现，命令本身只打印状态；`--json` 输出机器可读形状。旧版裸 `.mjs` 仍会加载，但不能被 install/remove。

## Options

| 选项 | 含义 |
|---|---|
| `--max-total-tokens <n>` | 会话级 token 预算（输入+输出，整个会话累计）；越过就带 `budget exceeded: …` 让该轮失败。写进会话头，resume 保留 |
| `--max-input-tokens <n>` / `--max-output-tokens <n>` | 可选的单侧会话上限；都必须配合 `--max-total-tokens` |
| `--resume [id]` | 恢复最近会话，或指定会话 |
| `--session <id>` | 打开或创建该会话 |
| `--provider <name>` | 模型 provider，默认 `deepseek` |
| `--model <name>` | 模型名，默认 `deepseek-chat` |
| `--mode <id>` | 新会话的 Agent 模式 id：内置 `chat` / `react` / `plan-execute`，或 `<home>/modes/<id>.md`；省略时先用 `modes use` 记下的缺省，最后回落到内置 `react` |
| `--cwd <dir>` | 文件工具的工作目录 |
| `--home <dir>` | base harness home，默认 `.harness` |
| `--title <text>` | 新建或恢复会话的显示标题 |
| `--profile <name>` | 从 `<home>/profiles/<name>/profile.json` 选择能力 profile，默认 `default`；非默认 profile 的会话、设置、commands 与插件数据都放在 `<home>/profiles/<name>` |
| `--dump-profile` | 打印解析后的 profile `{ name, entry, dir, bundles, compose, rows, warnings }` 并以 0 退出（只读清单，不加载 bundle） |
| `--dump-config` | 加载 profile 的 bundle，打印组合后的行配置 `{ name, dir, bundles, rows, sessionRows, profileWarnings, composeWarnings }` 并以 0 退出；`rows` 保持 `disabled`/`insert` 之后的挂载顺序 |
| `--dump-config-schema` | 加载 bundle，打印 `profile.json` 的 draft 2020-12 JSON Schema（`entry` 来自 `PROFILE_ENTRIES`；每个能力行与每个已加载 bundle 行各一个 `id` 钉住的分支，`config` 用该行字段级 schema / `configSchema`；未知行/compose id 不匹配任何分支，拼错会被拒绝而不是接受任意对象）并以 0 退出 |
| `--read-only-tools` | 禁止修改文件或执行命令的工具 |
| `--sandbox windows-low` | 用低完整性令牌执行 shell/job 命令；MCP/LSP/插件不受限 |
| `--telemetry` | 把本地遥测写进 `<home>/telemetry.jsonl` |
| `--yes` | 把 ask fallback 设为 allow |
| `--allow <regex>` | 命中则自动允许 shell 命令（可重复） |
| `--deny <regex>` | 命中则拒绝 shell 命令（可重复，优先于 allow） |

`new-harness sessions [--home <dir>]` 列出会话、第一条用户消息与会话头里的 Agent 模式 id（`[react]`）；没有模式字段的会话不显示。

`new-harness sessions search <query> [--json] [--limit <n>] [--regex]` 跨会话搜索标题与 user/assistant/tool 文本，返回每个会话的有界 `matches`（`seq`/`type`/`snippet`）；坏行以 `skippedLines` 报告，读不了的文件以 `error` 结果出现。`new-harness search <query> [--home <dir>] [--regex] [--limit <n>]` 是同样的搜索（文本输出）。

### 模式

`new-harness modes [list] [--json]` 列出内置模式与 `<home>/modes/*.md`，一行一个（`id (builtin)  组织方式  描述`）；`--json` 输出 `{ modes: [{ id, description?, builtin }] }`。`modes show <id> [--json]` 打印模式文件原文（内置模式没有文件时是规范化文本）；`--json` 输出 `{ mode, builtin, content }`，其中 `mode` 是 `{ id, description?, prompt?, capabilities, organization, policies? }`——模式不带模型、工具名或拓扑。`modes validate <id> [--file <path>|-] [--json]` 校验已存模式或候选文件（`-` 读标准输入），不写任何东西；不合法时打印 `invalid: <原因>` 并以退出码 1 结束。`modes use <id>` 校验后把它记为本 profile **新会话**的缺省模式（一行 `<home>/mode` 文件，`chat` / `run` / `tui` 与 web 入口都会读）；入口上的 `--mode` 仍然压过它，已打开的会话保持自己的模式，因为核心没有运行时 `setMode`。

`new-harness usage [<id>|--session <id>] [--json]` 统计已保存会话里记录的 token 用量：调用次数、输入/输出总量，以及 profile 的 `<home>/pricing.json` 给这些模型定过价时的分模型成本与总额（币种取价格表声明）。没有价格时命令照样以 0 退出，只报 token 与 `unknownCalls`，不编造金额。它同时读 `request/header` 上的估算字段给出最近一步的上下文压力：有模型上下文窗口时打印 `window`/`ratio`/`remaining`，估算漏掉图片时标 `partial`；没有估算的会话打印 `context  unknown`。输出：

```text
usage  session-mx7497ut-di727a  calls=2  input=3000000  output=500000
context  total=12000  window=200000  ratio=0.0600  remaining=188000
budget  total=5000000  used-input=3000000  used-output=500000  used-total=3500000  remaining=1500000
  stub-1  calls=2  input=3000000  output=500000  cost=4
cost  4 USD
```

`--json` 输出 `{ session, calls, inputTokens, outputTokens, usage, budget?, remaining?, context?, currency, models, total, unknownModels, unknownCalls }`；`context` 与 token-meter 的 `ContextPressure` 同形。会话里的模型调用没有 usage 时打印 `no usage recorded in this session`。

`new-harness trace [<id>|--session <id>] [--json]` 打印已保存会话的 turn → step → model/tool span 树，每个 span 带时长与状态（`ok`、`error`、`cancelled`、`running`）；不给 id 时读最近更新的会话，`--json` 输出结构化的 `TurnTrace[]`。

`new-harness replay [<id>|--session <id>] [--json]` 从已保存日志重建每步的模型请求并校验：打印每轮/每步请求摘要与 checks（`seq/monotonic`、`request/rebuild`、`tool/results`、`turn/closed`、`events/readable`），以及降级说明；失败的 check 会点名它依据的事件 `seq` 与类型，命令以退出码 1 结束。`--json` 输出完整 `ReplayReport`。没有请求证据的日志判 `request/rebuild` 失败（退出码 1）；`degraded` 只在空日志时出现。

`new-harness eval run <dir> [--json]` 把 `<dir>` 下的用例目录（目录本身也算一个用例）在只装 core 行的最小 harness 上重跑：`<case>/session.jsonl` 是录制，`<case>/case.json` 可选，形如 `{ name, mode, expect: { turns, tools, replies }, fault: { call, kind } }`，其中 `mode` 是 Agent 模式 id。运行器先校验录制，再用脚本化 provider 与回放的工具结果逐轮喂录制里的输入——不跑真实工具、不访问网络、不打开用户会话。每个用例打印 `PASS`/`FAIL` 与轮数/工具数/调用数，失败时给出断言与期望 vs 实际；有失败即以退出码 1 结束。`--json` 输出 `{ dir, ok, cases }`，每个用例带 `failures` 与实际产出的 turns/replies/tools/outcomes/errors。`fault` 用例只有在注入的那次模型调用真的以 `agent/error` 暴露、且该轮以 `failed`（`throw`）或 `cancelled`（`abort`）收尾时才算通过；注入从未发生判失败。

`new-harness rpc [--home <dir>] [--cwd <dir>] [--profile <name>] [--session <id>] [--resume] [--yes]` 不启动 REPL，而是在 stdin/stdout 上起一个 JSON-RPC 2.0 server：每行一条 JSON 消息，stdout 只写协议，诊断走 stderr。它先发一条 `ready` 通知，然后应答 `run`（用 `event` 通知报正文增量、工具调用、工具结果与错误）、`cancel` 与 `shutdown`；`shutdown` 与 stdin EOF 都会释放 harness。会话缺省新建（`--session`/`--resume` 可改），不传 `--yes` 时 shell 审批一律拒绝。协议表、错误码与限制见 [`@new-harness/sdk-rpc`](../../packages/sdk/rpc/README.zh.md)。

`new-harness browser open <url> [--json]` 用本机 headless Edge/Chrome 打开一个 http(s) 地址，打印页面标题、最终地址与可见正文（正文在 8000 字符处截断并标 `[truncated]`）；`--json` 改打完整的 `BrowserPage` 记录。`new-harness browser shot <url> [--out <file>] [--json]` 存一张 PNG 并打印 `screenshot saved to <path> (1280x800)`，不给 `--out` 时落在系统临时目录；`--json` 打印 `{ path, width, height }`。这条命令只挂 `ctx.browser` 与 `@new-harness/browser-local`，不打开会话、不读 profile、不组 harness。`BROWSER_PATH` 用来指定浏览器可执行文件。机器上没有 Edge/Chrome、或 `BROWSER_PATH` 指向不存在的文件时，命令把 `new-harness browser: <原因>` 写到 stderr 并以退出码 1 结束，不会挂起等待。

所有读写运行时数据的命令（`chat`、`run`、`sessions`、`search`、`export`、`turns`、`usage`、`trace`、`replay`、`fork`、`settings`、`providers`）都接受 `--profile <name>`。`--home` 是 *base* home（`profiles/` 的容器）；`default` 直接用它，其它 profile 读写 `<home>/profiles/<name>`——会话、`settings.json`、commands、`llm.json` 与插件数据都和该 profile 的 `profile.json` 放在一起。

`new-harness providers [--home <dir>] [--profile <name>] [--json] [--refresh]` 打印该 profile 已挂载的 provider：每个 provider 的 id、`configured`、baseURL 来源（设置键与描述缺省值）、发现缓存里的模型目录，以及 `llm.json` 配置了失败策略时的生效策略（文本是 `policy: retry=2 fallback=openai/gpt-4o limits=2/60`；`--json` 里是 provider 条目的 `policy` 字段），随后是该 profile `llm.json` 的诊断（`Harness.llmWarnings`）。首行给出 profile 名与数据根；`--json` 输出 `{ profile, providers, warnings }`。不带 `--refresh` 时目录就是上一次成功发现的缓存——通常是空数组，这不是错误。它按 profile 的行组装 harness，不调用模型；配置被拒或 provider 未挂载时退出码仍为 0。

`--refresh` 会向每个 provider 的端点询问它实际提供哪些模型，把刷新后的目录打印成 `models: <ids>`，并且某个 provider 失败也以退出码 0 结束：失败原因记成 `catalog error: <message>`（`--json` 里是 `catalogError`），其余 provider 照常刷新；没有探测函数的 provider 直接跳过。发现需要凭证与网络：缺 key 会显示成 catalog error。配合 `--json` 时，每个 provider 条目带 `models`、可选的 `catalogError`，以及 `llm.json` 配置了策略时的 `policy`。

`new-harness profile install <spec> | remove <name> | sync | list [--home <dir>] [--profile <name>] [--pm npm|pnpm]` 管理装进 `<home>/profiles/<name>/` 的 bundle 包，profile 缺省 `default`。`install` 在 profile 的 `package.json` 缺失时先写最小清单，在该目录跑 `npm install --no-audit --no-fund --ignore-scripts <spec>`，打印装上的包名/版本/`engines.newHarness`，并把包名追加进 profile 的 `bundles`；声明的 `engines.newHarness` 不接受宿主版本时，安装失败、把包卸掉、以退出码 1 结束并把原因写到 stderr。`sync` 按 profile 的 `package.json` 重装依赖（不带 spec），打印从 profile 目录解析到的 bundle；解析不到的以 `profile:` warning 写 stderr、不让命令失败（丢 `node_modules` 或 profile 换机器后用它）。`remove` 卸载包、从 `bundles` 删掉名字（原本不在清单里时打印 `bundle "x" is not in profile "y"`）、删掉变空的 `node_modules/@scope` 目录，并清掉该包在 `package-lock.json` 里的残留记录，所以本地 `file:` 依赖不会留一条指向源目录的 `extraneous`。`list` 每行打印一个 bundle 名。`--pm pnpm`（或简写 `--pnpm`）只透传、这里没测过；npm 是缺省也是支持路径。

配置优先级（含行挂载的例外）只在根 README 的“配置优先级”一节维护。整个解析后的 profile 会传给 `createHarness`，所以 `bundles` 决定加载哪些 bundle 包、`compose` 给这些行打补丁；应用不了的 `compose` 条目（未知行 id、缺失 insert 锚点）以 `profile: compose: ...` 写到 stderr，不阻断会话；`--dump-profile` 的输出同时带 `bundles`/`compose`。三个 dump flag 都是独立的只读退出：`--dump-profile` 只读清单，`--dump-config` 与 `--dump-config-schema` 先加载 bundle（加载失败退出码 1），所以打印的是真正会挂载的行。`run` 也接受这些 flag，且不需要 prompt。

## Known Limitations

- 流式只覆盖正文；工具调用与结果在 step 结束后显示。
- shell 命令默认询问 `y/N`，除非命中规则；`--sandbox windows-low` 增加 OS 级写隔离。
- 可用 `fetch_url`；设置 `TAVILY_API_KEY` 后启用 `web_search`。
- `git_status` / `git_diff` / `git_log` 是只读 git 工具。
- system prompt 每轮包含当前时间、时区、工作目录与平台。
- `ask_user` 会在终端向你提问。
- `todo_write` / `todo_read` 维护开发者工作记录用的会话内清单；条目只作记录，不代表用户当前要求，也不会被工具调度或执行。
- `skill_list` / `skill_load` 读取 `<home>/skills/*/SKILL.md`。
- `<home>/mcp.json` 里的 MCP 服务器提供 `<server>__<tool>` 工具。
- `profile install` / `profile sync` 只跑 npm；装上的 bundle 由 `createHarness` 把 profile 自己的目录当作 bundle `baseDir` 解析。
- profile 入口 `acp` 可以声明但没实现：以退出码 1 结束，不会回落到 chat。`web`/`sdk`/`headless` 都是动态 import，选中的那个入口包坏了只会在这个入口真正启用时失败。
- `sdk` 入口的 REPL 需要 TTY；stdin 来自管道时直接退出（脚本应改用 `headless` 入口的 profile）。
- `rpc` 没有交互审批、也不注册 `ask_user`：不传 `--yes` 时 shell 命令一律拒绝，协议里没有回答审批的通道；改了 `profile.json` 也不会热重载（重启 server）。
- `browser open` / `browser shot` 需要本机装有 Edge 或 Chrome（`BROWSER_PATH` 可覆盖路径），只读、不能点击输入，等待靠 `--virtual-time-budget` 而不是真实网络静默，加载晚的页面可能被提前截住。
- 一个进程一个会话；没有会话选择器。
- 计划需要交互评审：`run` 一次性入口与非 TTY 的 `rpc` 没有评审通道，模型调到 `exit_plan` 会失败关闭（计划保持）；`chat` 的评审走终端提问。
- `/plan` 与 `/plan off` 不接受附件（CLI 本身没有附件输入）；`/plan <message>` 只发送文本。
- 任务只在 chat 进程里可控：`/jobs`、`/job`、`/job kill` 只在 chat REPL 有效；`new-harness jobs` 读历史，`jobs output|kill` 在独立进程里如实报错。进程退出时仍在运行的任务会被取消，但 teardown 的 `job/end` 可能来不及落盘（历史保持 `unknown`）。
- `plugins` 命令会真实组装并执行已启用插件（与 Web 插件页一致），因此坏插件/插件副作用会在命令里发生；`reload` 重建全部插件而不是单个热替换；`install` 只复制本地目录，没有注册表或版本下载。
