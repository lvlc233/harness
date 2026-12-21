---
description: "运行中 harness 的 HTTP API：chat SSE、附件、会话与轮次查询；不拥有页面、端口或组装。"
kind: "package-reference"
---

# @new-harness/host-api

[English](README.md) | 中文

## Summary

`@new-harness/host-api` 把 `Harness` 变成 `/api/*` 的请求处理器。它拥有 chat SSE、附件上传、会话/轮次查询、Agent 模式的列出与编辑、鉴权检查与单轮并发；不拥有端口、页面或 harness 的组装方式。Web host、桌面外壳或测试服务器可以复用同一套 API。

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations](#known-limitations)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

```text
import { createHarnessApi } from '@new-harness/host-api'
import { createServer } from 'node:http'

const api = createHarnessApi({ harness, cwd, authorize, requireLoopbackHost: true })
createServer((request, response) => { void api.handle(request, response) }).listen(4173)
```

`requireLoopbackHost: true` 让处理器只接受指向 loopback 的 `Host`（`127.0.0.1`、`localhost`、`[::1]`，忽略端口），其余一律 `403 host not allowed`。无 token 的本机部署应当打开它：它挡的正是 DNS rebinding——`evil.com` 上的页面把域名指到 `127.0.0.1`，浏览器发 `Host: evil.com` 配 `Origin: http://evil.com`，这对「同源」用 `Origin`/`Host` 等值比对是拦不住的。非 loopback 绑定只有在强制 token 时才应关掉它。

路由：

- `GET /api/session` → `{ sessionId, home, selection, mode }`（会话有 token 预算时额外带 `budget` 与 `usage`）；`selection` 是该会话当前的 `{ provider, model, reasoningEffort? }`，`mode` 是会话的 Agent 模式 id；
- 提供 `switchSession` 时，`POST /api/session` 接受 `{ sessionId?, mode?, budget?, workspace? }`。省略 `sessionId` 新建，指定 id 时只恢复已有会话，目标不存在返回 `404`。空 `mode` 或给已打开的会话指定不同模式返回 `400`。`budget` 在切换前校验，通过 `Harness.setBudget()` 写入。响应包含会话 id，指定预算时附带 `budget` 和 `usage`。
- `POST /api/session/delete` 传 `{ sessionId }`。`deleteSession` 成功删除空闲会话时返回 `{ sessionId, deleted: true }`，可删除当前会话。非法 id 返回 `400`，目标不存在返回 `404`，正在运行或写权冲突返回 `409`，存储或清理失败返回 `500`。
- `GET /api/modes` → `{ modes: [{ id, description?, builtin }] }`（提供 `listModes` 时）。列表行只给 id、描述与「是否被同名文件覆盖」，能力/组织在详情路由里；
- `GET /api/modes/<id>` → `{ mode, builtin, content }`（提供 `readMode` 时）：`mode` 是模式本体（`id`、可选 `description`/`prompt`、`capabilities`、`organization`；不含模型、工具名或拓扑），`builtin` 表示是否有同名文件覆盖内置模式，`content` 是文件原文（内置模式没有文件时是规范化文本）。未知 id `404`，文件坏掉 `500`；
- `POST /api/modes/validate`，body `{ id, content }` → `{ ok: true, mode }`（提供 `validateMode` 时）；文本不合法或 id 不一致 `400 { ok: false, error }`（校验在宿主，这里只做路由）；
- `POST /api/modes`，body `{ id, content }` → `{ mode }`（提供 `saveMode` 时）；`DELETE /api/modes/<id>` → `{ deleted }`（提供 `deleteMode` 时）：没有文件的内置模式删不掉并回 `false`；覆盖内置的文件删掉后回落到内置版本；
- `POST /api/compact`（无 body）→ 写了检查点时返回 `{ outcome: 'applied', checkpointSeq, pruned, historyBeforeTokens, historyAfterTokens }`；没有可做的压缩时返回 `{ outcome: 'nothing', reason, pruned? }`（`nothing-to-compact`、`auto-disabled`、`no-route`、`no-safe-boundary`、`pruned-enough`、`suppressed`、`no-capacity` 或稳定的压缩失败原因）。手动入口不受 token 阈值门约束：低于触发阈值也会压，只有找不到可安全替换的跨度时才回 `nothing-to-compact`。它执行 `Harness.compactNow()`，只在 agent 空闲时跑：本进程已有轮在流式执行、或 agent 处于 `running`/`stopping` 时回 `409` 与 `{ outcome: 'busy', reason }`（`agent-not-idle`、`turn-open`、`compacting`、`changed`），不排队。`CompactionError` 映射成 `400` 带 `{ error, code }`（配置/输入问题：`CONFIG_INVALID`、`CAPACITY_TOO_SMALL`、`NO_CAPACITY`、`SUMMARY_INPUT_OVER_BUDGET`）、`409`（`CANCELLED`）、`500`（`FLUSH_FAILED`/`PRUNE_WRITE_FAILED`）、`502`（摘要模型失败）。会话没打开时 `404`。`error` 是服务的稳定文案，provider 原文不会走到这条路由；
- `POST /api/session/budget`，body `{ budget: { maxTotalTokens, maxInputTokens?, maxOutputTokens? } | null }` → `{ sessionId, budget?, usage }`：设置或清除会话预算（`null` 清除）。缺 `budget`、未知字段、缺 `maxTotalTokens` 或非正整数 `400`；写会话头失败 `500`；
- `POST /api/session/model`，body `{ provider, model, reasoningEffort? }` → `{ selection }`：切换既有会话的模型选择。缺 `provider`/`model`、或 `reasoningEffort` 为空串时 `400`；会话没打开时 `404`；写会话头失败时 `500`。运行中允许切换：切换从下一次模型请求生效，正在流式执行的请求保持启动时的选择；
- `POST /api/session/mode`，body `{ mode, pin? }` → `{ sessionId, mode, pinnedMode? }`（提供 `switchMode` 时）：切换会话的 Agent 模式。目标模式就是当前模式时不重建 harness，但仍要把 pin 落盘，所以两种情况下 `pinnedMode` 都是真的；它从会话头读回，与 `GET /api/session` 报的是同一个字段。会话头里有 pin 时才有 `pinnedMode`；`pin: false` 或省略**不会**清掉已有 pin。空 `mode` 或非布尔 `pin` 是 `400`，会话没打开 `404`，正在跑一轮 `409`，写会话头失败 `500`；
- `POST /api/session/route`，body `{ message, context? }` → `{ mode, reason? }`（提供 `routeMode` 时）：单独判一次这条消息该由哪个 Agent 模式接，不写会话记录、不改会话状态。发送路径不依赖它——`POST /api/chat` 收下消息后自己判一次；这个端点留给需要单独判定的工具与调试。`message` 为空或 `context` 不是字符串是 `400`，会话没打开是 `404`，判定失败是 `500` 且报的是判定给的分类原因；
- `POST /api/session/pin`，body `{ mode: string | null }` → `{ sessionId, pinnedMode? }`（提供 `setSessionPin` 时）：只写/清 pin，不切换模式。`null` 清除；固定成一个不是当前模式的模式等于切换模式，`400` 拒绝。这个入口与上一个入口写、读的是同一个会话头字段，不会各说一套；

outeMode 时）：一次真实模型调用判定这条消息该由哪个 Agent 模式接，不写会话记录。它不返回界面动作：让状态上屏是模型在回复里发起的 present，不是路由结果。message 为空或 context 不是字符串是 400，会话没打开是 404，provider 失败是 500；\n- POST /api/session/pin，body `{ mode: string | null }` → `{ sessionId, pinnedMode? }`（提供 `setSessionPin` 时）：只写/清 pin，不切换模式。`null` 清除；固定成一个不是当前模式的模式等于切换模式，`400` 拒绝。这个入口与上一个入口写、读的是同一个会话头字段，不会各说一套；
- `GET /api/session/queue` → `{ sessionId, queue }`：列出本进程内尚未执行的排队消息；`POST /api/session/queue`，body `{ message }` → `{ queued: { id, content, at } }`：运行中或空闲时都可入队，当前轮结束后按序执行，空白消息 `400`。`DELETE /api/session/queue/<id>` → `{ removed, id }`：删除尚未执行的消息；已经投递或不存在时 `404`。排队只活在宿主进程内，没有 header / record 条目，重启后消失；
- `POST /api/session/steer`，body `{ message }` → `{ injected: true, sessionId }`：把消息注入**正在运行**的当前轮下一步，不新开一轮；空白 `400`，没有进行中的轮时 `409`（错误提示改用 queue）；
- `POST /api/session/fork`，body `{ sessionId, atSeq? }` → `{ sessionId, forkedFrom, atSeq? }`：复制源会话的事件前缀到新会话。`atSeq` 含切点，允许落在开放轮次中间；省略时复制到最近的轮次边界。`sessionId` / `atSeq` 非法 `400`，源会话不存在 `404`，宿主没提供 fork 能力 `501`；本路由只创建新会话，不切换过去；
- `GET /api/jobs` → `{ schemaVersion, available, jobs }`：当前会话可见的后台任务（自己的 + 无主任务），按启动时间从新到旧。实时行来自 `ctx.jobs`（`live: true`，带输出字节数）；进程里没有的任务从会话 record 的 `job/start` / `job/end` 折叠出来（`live: false`）。只有 start 没有 end 的行状态是 `unknown`：不完整历史，不推断、不重放。`available: false` 表示 harness 没挂载任务注册表；
- `GET /api/jobs/<id>/output?offset=` → 按绝对字节偏移读保留输出，**不消耗模型游标**：`{ id, status, live, output, from, nextOffset, lostBytes, outputBytes }`。历史任务没有输出环，返回 `unavailable: true` 与原因（输出只在内存里）；未知或不可见 id 返回 `404`，`offset` 不是非负整数返回 `400`；
- `POST /api/jobs/<id>/kill` → `{ outcome: 'requested' | 'already-finished', job }`：代用户停止一个任务（原因 `cancelled by the user`）。未知或不可见 id 返回 `404`，只有历史记录、进程里已不在运行的任务返回 `409`；`already-finished` 表示任务早已结算。owner 校验由注册表按 `x-session-id` 强制，别人的任务同样按不存在处理；
- `GET /api/tasks` → `{ schemaVersion, available, tasks }`：调用会话可见的持久任务（自己的加无主），更新时间从新到旧；本 harness 没挂任务库时 `available: false`；
- `POST /api/tasks`，body `{ title, instruction, kind? }` → `{ task }`（`pending`）；字段缺失/类型不对 `400`，没挂 `@new-harness/tasks` 的 harness `501`；
- `POST /api/tasks/<id>/start|retry|cancel` → 转换后的 `{ task }`。`start` 只接受 pending，`retry` 只接受 failed/interrupted/cancelled，`cancel` 只接受 pending/running；非法转换 `409`，未知或不可见 id `404`。这些 HTTP 路由是用户显式操作，不询问审批；模型工具 `task_start` / `task_retry` 才会走 `ctx.approval`；
- `GET /api/sessions` → `{ sessions }`（提供 `listSessions` 时，行内可带 `mode`：会话的 Agent 模式 id）；`GET /api/sessions/search?q=<text>&limit=<n>` → `{ query, limit?, results }`（提供 `searchSessions` 时）：`q` 必填且非空，`limit` 必须是正整数；搜索语义与坏行报告由 `@new-harness/session-query` 定义，非法参数 `400`；
- `GET /api/trace?sessionId=<id>` → `{ schemaVersion: 1, sessionId, trace }`（提供 `trace` 时）：省略 `sessionId` 用当前会话；未知会话 `404`，构建失败 `500` 且带 `error`，显式空 `sessionId` 是 `400`；trace 的 turn/step/model/tool 形状由 `@new-harness/session-trace` 定义；
- `GET /api/plugins` → `{ plugins }`（提供 `listPlugins` 时）：每行 `name`、`version?`、`status?`（loaded/failed/disabled/blocked）、`error?`、`description?`、`dependencies?`、`permissions?`（`tools`/`services` 声明，不是安全边界）、`contentHash?`、`source?`（installed/dev）；
- `POST /api/plugins/reload|enable|disable`，body `{ name }` → 对应插件状态/动作（提供回调时）；`POST /api/plugins/install`，body 只接受 `{ path }`（本地安装/升级事务，`installPlugin`）或 `{ spec }`（npm registry 安装，`installPluginSpec`）之一 → `{ plugin }`；`POST /api/plugins/remove`，body `{ name }` → `{ removed }`：删除已安装包（提供 `removePlugin` 时）。body 非法 `400`，插件层的依赖/清单/权限错误会作为 `400` 的 `error` 返回；
- `GET /api/turns` → `{ turns }`，来自 session projection；
- `GET /api/health` → `{ ok: true }`；
- `POST /api/attachments`，body `{ mediaType, data, name?, kind? }` → `{ ref }`；body 里的 `data` 是 base64。`kind: 'file'`（或省略 `kind` 且 `mediaType` 非图片类型）走 `ctx.attachments.putFile()`，存成带必需 `name` 的文件引用；其余按图片走 `put()`。附件错误按 `400`（形状/base64 非法）、`413`（过大）、`415`（类型不支持）、`507`（存储配额超限）映射；
- `GET /api/attachments/<sha256>` → 返回存储的字节，`content-type` 取引用的 mediaType，`cache-control: immutable`。带 `?mediaType=<type>&name=<file>` 且类型非图片时走 `readFile()` 读文件；图片类型或没有 `mediaType` 时按四种允许的图片 mediaType 依次 `has()`，命中后 `read()`。非法或缺失 id 返回 `404`；没有挂载附件 provider 时两条附件路由都返回 `404`；
- `POST /api/chat`，body `{ message }` 或 `{ blocks }` → `text/event-stream`，事件 `judge`、`delta`、`assistant-blocks`、`tool`、`tool-result`、`present`、`present-failed`、`action`、`action-failed`、`approval`、`error`、`done`；`judge` 一定是第一个事件，数据与这一轮写进记录的 `mode/decided` 相同：`{ mode?, active, switchedFrom?, provider?, model?, reason?, ms?, usage?, error? }`——`active` 是这一轮实际开工的方式，`switchedFrom` 只在真的换过时出现，判定失败时 `mode` 省略，`provider` / `model` 是判定那次调用落到的路由（`llm.json` 配了 `judge` 模型时与这一轮自己的路由不同），`error` 是这一轮没按判定开工的真原因；判成当前方式不占一行，判成别的并换过去占一行；present 事件携带写进会话记录的一次「状态上屏」接受或拒绝；`action` / `action-failed` 携带模型在回复里发起的一次能力动作的执行结果或失败原因（同样写进会话记录，不是工具调用）；blocks 为 `{ type: 'text', text }` / `{ type: 'image', attachment }` / `{ type: 'file', attachment }`，存在时优先于 `message`，最多 32 条，且至少要有非空文本或一份附件。`assistant-blocks` 携带 `assistant/message` 的 `blocks`（助手回复图片只给引用），并在该消息的 `tool` 事件之前发出，客户端据此把图片挂到当前助手气泡；老客户端忽略它；
- `POST /api/approval`，body `{ id, allow }` → `{ resolved }`（提供 broker 时）。提示带 `command` 与它的 `cwd`，`allow: true` 表示允许。body 按 JSON 解析（格式错 → `400`）；挂起项绑定了会话时，请求必须用 `x-session-id`（或 `?sessionId=`）带上同一会话。id 是随机 UUID，不是自增序号。跨站写在进入这个处理器之前已被拒绝（见 host README 的威胁模型）；这里不再检查 content-type，因为 Origin 层已经覆盖浏览器的表单提交；
- `GET /api/status` → 宿主状态载荷（提供 `status` 时）；当前会话有 token 预算时，响应额外带 `budget` 与 `usage`（`{ inputTokens, outputTokens, totalTokens }`）——没设预算的宿主保持旧形状；宿主填了 `context` 时，载荷还用 `{ estimatedInputTokens, contextWindow?, ratio?, partial }` 描述当前上下文压力：最近一步的输入估算总量、模型能力声明窗口时的分母、`estimatedInputTokens / contextWindow` 之比，以及总量是否漏掉了没有估算的图片。`context` 只是结构性字段——本包只声明形状、从不计算它，所以不填它的宿主保持旧载荷形状；
- `GET /api/models` → 宿主模型目录（提供 `models` 时；回调可以同步返回载荷，也可以返回 Promise，路由会 await）：`{ schemaVersion, default, primaryRoutes, selection?, providers?, llmWarnings? }`，其中 `selection` 是当前会话的模型选择（与 `default` 不同：`default` 是配置面的默认路由），`providers` 为 `[{ id, label?, configured, error?, models: [{ id, label?, contextWindow?, maxOutputTokens?, reasoningEfforts?, inputModalities?, systemPromptUpdate? }], catalogError? }]`，`llmWarnings` 为该 profile 的 `llm.json` 诊断（`Harness.llmWarnings`，无诊断时是空数组）；宿主把自己的 LLM 注册表与配置诊断投影成这两个形状，没有对应信息时省略 `providers`/`llmWarnings`。`models` 是最近一次成功发现的目录（刷新成功前为空数组），`catalogError` 是该 provider 最近一次失败的原因，失败时保留上一次成功的 `models`；
- `GET /api/llm` → `{ schemaVersion, home, default, judge, selection?, providers, warnings }`（提供 `readLlmConfig` 时）。`default` 与 `judge` 是 `llm.json` 里的两条模型路由，也就是两个用途：`default` 是入口没有显式 route 时新建会话用的模型，`judge` 是判断一条消息该由哪种方式接时用的模型。两者形状都是 `{ provider, model }`，文件没写时都省略——`judge` 缺席表示判定跟着 `default` 走，不是判定关掉了。provider 行为 `[{ id, label?, baseURL?, defaultBaseURL?, apiKeyEnv?, apiKeyEnvSet, apiKeyMasked?, configured, error?, catalogError?, models }]`：`baseURL` 是当前生效的端点，`apiKeyEnv` 是环境变量**名**，`apiKeyEnvSet` 表示该变量此刻是否有值，`apiKeyMasked` 只在宿主把 key 存在磁盘上时出现——它只是给人看的掩码，永远不是 key。`warnings` 是宿主的 `llm.json` 解析诊断。响应里除掩码外不出现任何形式的密钥；
- `PUT /api/llm`，请求体 `{ provider?, baseURL?, apiKey?, apiKeyEnv?, default?, judge? }`（提供 `saveLlmConfig` 时）→ 与 `GET` 同形状的快照。请求体是单个 provider 的增量更新：省略字段表示不改，`null` 表示清除，空串被拒（它没有指名要清除什么）。`default` 与 `judge` 取值是 `{ provider, model }` 或 `null`（清除），两者互不牵连——只改判定不能动默认路由。路由指向宿主没挂载的 provider 是 `400`，不静默丢弃。`apiKey` 与 `apiKeyEnv` 互斥——两个都传非 null 值即 `400 { error: "apiKey and apiKeyEnv are mutually exclusive; set exactly one" }`，凭据只有一个来源。校验与落盘由宿主负责：它写 `<home>/llm.json`、让配置立即生效、刷新模型目录并返回新快照；失败时抛 `LlmConfigError`（调用方能修的问题 400，写失败 500），且不改动已有文件。没有 `DELETE`：清除走 `PUT` 传 `null`；
- `GET /api/commands` → `{ schemaVersion: 1, commands: [{ name, description }] }`（提供 `commands` 时）。只列斜杠命令的名字与说明，模板正文留在宿主；命令目录不存在时是空数组，不是 `404`；
- `GET /api/notes` → `{ schemaVersion: 1, notes: [{ text, at }] }`（提供 `readNotes` 时）；`POST /api/notes`，body `{ text }` → 追加后的完整载荷（提供 `addNote` 时）。`text` 必须是非空字符串，否则 `400`；宿主落盘或读取失败分别回 `400` / `500` 带原因，不伪装成功。落盘位置与格式由宿主决定；
- 提供 `usage` 时，`GET /api/usage` 返回 `{ schemaVersion, sessionId, calls, inputTokens, outputTokens, currency?, total?, models, unknownCalls, context? }`。回调接收 `x-session-id` 或 `?sessionId=` 指定的已打开 harness，省略时读宿主当前会话，指定未打开会话返回 `404`。模型缺价时省略 `total`，调用数计入 `unknownCalls`。可选的 `context` 与 `StatusPayload.context` 同形。
- `GET /api/history` → `{ turns }`，取自宿主的 `history` 回调；
- `GET /api/tree?path=<dir>` → 一层目录（`entries`、`truncated`，提供 `tree` 时）；
- `GET /api/file?path=<file>` → `{ text }`（提供 `file` 时）。

`tree` 与 `file` 拿到的是 `path` 查询参数原文；把它限制在工作目录内、拒绝非普通文件或过大文件是宿主的职责。回调抛错（包括拒绝路径）统一变成 `400 { error }`。

`expandSlashCommand` 是用户文本进会话的唯一闸口：`POST /api/chat`（只在 body 带 `message` 时，带 `blocks` 不展开）、`POST /api/session/queue` 与 `POST /api/session/steer` 各调它一次，因此记录里留下的与模型读到的都是展开后的同一份正文。不是已定义命令的文本（`/usr/bin`、单独一个 `/`）是普通消息，原样返回，不算错误。抛出时回 `400 { error }` 且不开始这一轮：接口不退回原文，否则模型会读到一条用户没写过的 prompt。`POST /api/chat` 的第一帧是 `event: input`，载荷 `{ text }`——这一轮展开后的正文。页面用它替换自己那条乐观气泡，因此屏幕上那条消息与记录里的 `turn/input` 是同一个字符串，刷新前后都对得上。

## Understand the implementation

处理器先按 `requireLoopbackHost` 校验 Host（必须是 loopback 名字，否则 `403 host not allowed`），再对改变状态的方法做同源判定：`Origin` 或 `Sec-Fetch-Site` 指向别的来源时直接 403；两个头都没有（curl、SDK）放行——浏览器跨站写请求至少会带其中一个。然后调用 `authorize`，失败统一 401；再按方法与路径分发。宿主提供 `harnessFor` 时，请求可用 `x-session-id`（或 `?sessionId=`）指定已打开会话；未知 id 返回 404。模型切换直接调 `Harness.selectModel()`：body 形状先校验成 400，持久化或写头失败是 500；`busySessions` 不拦它们，因为切换的语义本来就是「下一次请求生效」。同一会话并发 Chat 返回 409，订阅 `loop/delta`、`record/append`、`agent/error` 与审批 broker，发送提示词，等 idle，取消订阅，最后发 `done`。`createApprovalBroker()` 把挂起的 `approve` 回调变成 SSE `approval` 事件；客户端回应后 resolve，断开或轮次结束会拒绝剩余请求。任务路由把 `harness.ctx.get('jobs')` 与 `harness.record.events()` 合并：实时注册表优先，历史只补进程里已经不在的任务；每次读取都带调用方会话 id，owner 围栏由注册表本身执行。客户端断开连接会取消当轮。附件按原始 body 读取，由宿主自己的 `attach.ts` 保存（`<cwd>/attachments/<name>`，这是旧的文件上传路径，与消息附件引用不同）。消息附件走会话的 `ctx.attachments`：`POST /api/attachments` 校验 JSON body 后交给 `put()` 或 `putFile()`；`GET /api/attachments/<sha256>` 在查询串给出非图片 `mediaType` 时走 `readFile()`，否则按四种允许的图片 mediaType 依次 `has()`，命中后 `read()` 再返回字节。轮次查询用 `@new-harness/session-projection` 投影当前 record。

## Further Exploration

- [`@new-harness/session-projection`](../../session/projection/README.md)——轮次摘要。
- [`@new-harness/auth`](../../auth/auth/README.md)——Bearer token 辅助。
- [`apps/web`](../../../apps/web/README.md)——这个 API 的客户端。

## Model Experience

### What the model sees

只看到通过 `POST /api/chat` 发来的 prompt；API 不改变 prompt 组装。

### Token effect

一个请求一轮。

### KV Cache effect

无。

## Known Limitations

- **一个 API 一个会话。** 会话切换由宿主的 `switchSession` 回调（`POST /api/session`）负责；这里只按 `x-session-id` 找已打开的会话。
- **模型切换不校验可用性。** `POST /api/session/model` 只校验形状；provider 未配置或模型不在目录里由下一次请求的 `ctx.llm` 报错，与「目录名仅供呈现」一致。
- **同一时刻只处理一条 chat。** 第二个 chat 请求得到 409，错误文本会指向 `POST /api/session/queue` 与 `POST /api/session/steer`；模型切换与计划切换不受这条限制。队列本身在 harness 内存里，web 宿主重启后丢失。
- **任务输出只在宿主进程里。** `/api/jobs` 能列出历史任务（从 record 折叠），但 `/output` 对历史行只返回 `unavailable`；进程重启后输出不可恢复。`known` 之外的历史状态保持 `unknown`，不猜完成/失败。
- **没有 WebSocket 或可恢复流。** 断开即取消，没有恢复游标。
- **预算执行在 harness，不在 API。** 这些路由只校验、持久化与暴露预算；累加 usage 与让轮次失败的是 loop。已经超预算的会话，下一次 chat 得到 SSE 错误；API 从不截断或改写历史。`usage` 由 harness 按 record 现算，所以不报 usage 的 provider 无法被预算约束。
- **状态载荷里的 context 是投影。** `StatusPayload.context` 镜像宿主测出的估算；API 既不计算估算，也不决定什么时候展示它，不填它的宿主照旧返回旧的状态形状。
- **鉴权是回调。** token 语义留在宿主。
- **没有 CORS 或 TLS。** 部署问题不在这个包。
- **models 载荷是结构类型。** `ModelsPayload.providers` 镜像 LLM 注册表 `LlmProviderInfo` 的子集，`ModelsPayload.llmWarnings` 镜像 `Harness.llmWarnings`，都不 import llm 包；投影由宿主负责，`default`/`primaryRoutes` 与宿主自己的路由保持一致。

## Dev Note

这个包存在，是为了让 Web app 不再拥有协议代码。下一个客户端（桌面或 SDK）可以指向同一组路由，而不用复制 `server.ts`。
