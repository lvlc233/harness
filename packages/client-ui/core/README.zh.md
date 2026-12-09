---
description: "前端共享底座：状态仓库、类型、格式化、平台差异、高亮注册、工作台定义、会话/运行时适配与空态建议"
kind: "package-reference"
---

# @new-harness/client-ui-core

[English](README.md) | 中文

## Summary

`@new-harness/client-ui-core` 放所有 UI 包共用的底座：zustand 状态仓库（`useUIStore`）、线上协议类型、格式化函数、平台快捷键文案、highlight.js 注册、工作台定义、会话/运行适配器、Agent 模式契约的接口与编辑模型，以及空态建议卡片（`./suggestions` 的 `suggestions`）。它不渲染任何界面。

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
import { useUIStore } from '@new-harness/client-ui-core/store'
import { cn, relativeTime } from '@new-harness/client-ui-core/format'
import { modKey } from '@new-harness/client-ui-core/platform'

const view = useUIStore((state) => state.view)
```

子路径：`./store`、`./types`、`./format`、`./platform`、`./highlight`、`./workbench`、`./harness-session`、`./harness-runtime`、`./mode-draft`、`./attachments`、`./suggestions`；`.` 汇总导出它们。`./suggestions` 只有空态建议卡片，不含项目、会话、通知或文件的样例数据。

## Understand the implementation

store 持有全部客户端状态，通过 `harness-runtime` / `harness-session` 与宿主通信，这两个模块是 `fetch` 与 SSE 数据上的纯适配器。事实数据一律来自宿主、不来自本地兜底：项目来自 `/api/status`，会话列表来自 `/api/sessions`，任务来自 `/api/jobs`，文件树来自 `/api/tree`；通知只由本标签页的真实运行事件累积，`./suggestions` 只放空态建议文案。类型是照着线上协议手写的，服务端载荷变了要先改这里。`attachments` 放 composer 附件与历史 blocks 的纯函数；`harness-runtime` 负责把图片上传到 `POST /api/attachments`，并把内容寻址引用换成缓存的 blob URL 供 `<img>` 使用（图片请求带不上 Bearer 头）。

会话级模型选择也走 `harness-runtime`：`selectHarnessModel(sessionId, { provider, model, reasoningEffort? })` 先确保会话已打开，再 `POST /api/session/model`；`/api/models` 的 `selection` 与 `/api/sessions` 每行的 `provider`/`model`/`reasoningEffort` 是同一份选择。store 的 `setModel()` / `setEffort()` 先本地更新让菜单立刻生效，再发请求，失败时回滚并弹错误提示；hero 首屏没有会话时只记草稿，首条消息建会话后由 store 把草稿写成会话选择。

provider 配置也由同一层适配：`readLlmConfig()` 打 `GET /api/llm`，返回 `{ schemaVersion: 1, home, default, selection?, providers, warnings }`；`writeLlmConfig({ provider, baseURL?, apiKey?, apiKeyEnv? })` 把单 provider 的增量发到 `PUT /api/llm`，返回宿主保存后产生的快照。省略的字段保持不变，`null` 清除字段；空串、以及同一次同时给 `apiKey` 与 `apiKeyEnv` 会被宿主拒绝。`LlmProviderConfig.apiKeyMasked` 是浏览器能拿到的唯一 key 形状，wire 类型里没有明文字段。

计划同样有客户端一侧的入口：`setHarnessPlanning(sessionId, active)` 走 `POST /api/session/plan`，`/api/sessions` 的 `plan` 被读成会话的 `planning`。store 的 `sendMessage()` 在把内容交给运行之前先识别 `/plan` 前缀（`planCommandOf()`）：`/plan` 与 `/plan off` 只切换状态、不产生消息，`/plan <message>` 先切状态再发剩余正文；hero 首屏只记 `draftPlan`，建会话时写进会话头。计划评审与命令审批共用同一个 SSE `approval` 事件，事件带 `plan` 时归约成计划卡（`toolKind === 'plan'`）。

Agent 模式也走同一层运行时适配：`listModes()` 打 `GET /api/modes`（`{ modes: [{ id, description?, builtin }] }`；每行必须带 `builtin`，缺了直接报错，客户端不再按内置 id 猜），`readMode(id)` 打 `GET /api/modes/:id`（`{ mode, builtin, content }`，`content` 是文件原文；缺 `content` 或 `builtin` 都报错，不自造全文），`validateMode(id, content)` 向 `/api/modes/validate` 发 `{ id, content }`，`saveMode(id, content)` 向 `/api/modes` 发同一个 body，`deleteMode(id)` 打 `DELETE /api/modes/:id`。`ModeSummary` / `ModeDetail` / `ModeValidation` 照这份 wire 形状手写；会话的 `mode` id 从 `/api/sessions` 读回，`createHarnessSession(workspaceId, title, mode)` 用 `{ mode }` 建会话。`./mode-draft` 只把服务端返回的 `mode` 本体读成可编辑草稿（`draftFromContract`，八种能力需求、`single` / `tool-loop` / `sequence` 阶段、`planning`、prompt），再序列化回文件全文；它不解析文件协议，本地只做输入形状检查（id 必填/格式、说明非空白、sequence 至少有阶段、阶段 id 必填），能力与组织方式的跨字段语义由服务端校验裁决。store 保存模式列表供新建会话选择器用（`modes`/`refreshModes()`，并记录 `modesLoaded`/`modesError`），hero 首屏记 `draftMode`；这条契约里没有节点、边或拓扑图。

插件与持久任务也在这里投影：`listPlugins()`（`GET /api/plugins`）返回 `PluginRow`，`permissions` 只在校验后端上报了 `tools` 数组时才出现（是声明，不是安全边界）；`installPlugin(path)` / `removePlugin(name)` / `reloadPlugin(name)` / `setPluginEnabled(name, enabled)` 打 `POST /api/plugins/<action>`，非 2xx 原样抛出服务端消息。持久任务走 `listTasks()`（`GET /api/tasks`，`{ schemaVersion, available, tasks }`；`available: false` 表示 harness 没挂任务库，是 UI 必须显示的事实）与 `startTask(id)` / `retryTask(id)` / `cancelTask(id)`（`POST /api/tasks/<id>/<action>`，404/409 原样抛）。列表载荷不是数组、行缺必填字段都抛错，不静默当空列表。

会话 token 预算在这个包里是只读类型：会话有预算时 `/api/status` 可能带 `budget`（`{ maxInputTokens?, maxOutputTokens?, maxTotalTokens? }`）与 `usage`（`{ inputTokens, outputTokens, totalTokens }`），`readHarnessServiceStatus()` 把它们作为 connected `ServiceStatus` 的可选字段带出。本包只镜像 wire 类型；设置/清除与执行（`POST /api/session/budget`、`budget exceeded`）都在宿主侧。没有预算的载荷保持旧形状，旧宿主就是两个字段都没有。

后台任务走 `harness-runtime` 的三个函数：`listHarnessJobs()`（`GET /api/jobs`，返回实时行与 record 折叠出的历史行，历史行 `live: false`）、`readHarnessJobOutput()`（`GET /api/jobs/<id>/output?offset=`，人类观察，不消耗模型游标）、`killHarnessJob()`（`POST /api/jobs/<id>/kill`）。store 的 `refreshJobs()` 把结果放进 `jobs` 并记录 `jobsError`/`jobsLoaded`；`killJob()` 与 `readJobOutput()` 只在用户操作时调用。任务状态没有样例数据，也没有本地乐观更新——页面如实显示宿主返回的内容。

执行轨迹走 `readHarnessTrace(sessionId?, signal?)`（`GET /api/trace?sessionId=`，省略时读当前会话）：返回 `{ schemaVersion: 1, sessionId, trace }`，类型与服务端 `@new-harness/session-trace` 的 turn/step/model/tool 形状对齐，但由客户端手写复制，避免把 Node 依赖带进浏览器 bundle。Inspector 的「轨迹」页只用这份载荷渲染，不自己重算耗时。

会话控制走 `queueHarnessMessage()`（`POST /api/session/queue`，返回 `{ id, content, at }`）、`listHarnessQueue()`、`removeHarnessQueued()`、`steerHarnessMessage()`（`POST /api/session/steer`，没有运行中的轮时宿主回 409、这里抛错）与 `forkHarnessSession()`（`POST /api/session/fork`，`atSeq` 含切点）。store 的 `sendMessage()` 在会话运行中不再拒绝：普通文本调用 queue 并提示「已排队」，`/steer <text>` 调用 steering 并提示已注入；提交成功后清空输入框（排队只发文本，附件会被清掉并提示）。队列是宿主进程内状态，store 不做本地排队镜像；页面刷新后重新从 `/api/session/queue` 读取。

## Further Exploration

- [`apps/client` 行解析](../../../apps/client/src/ui/rows.ts)——默认行如何解析与覆盖。
- [`apps/client` App](../../../apps/client/src/app/App.tsx)——slot 在哪里渲染。
- [`@new-harness/client-ui-core`](../core/README.md)——共享状态与类型。

## Model Experience

### What the model sees

不看到。这个包只渲染浏览器界面，没有文本进入模型上下文。

### Token effect

无。

### KV Cache effect

无。

## Known Limitations

- 没有 React 组件：这个包只有状态、类型与纯函数。
- 类型手写对齐线上协议，没有从服务端生成。
- 只有浏览器侧偏好会持久化到 `localStorage`（`harness.workspace.v1`：theme、accent、density、motion、preferences、`activeSessionId`），外加选中的工作台 id（`harness.selected-workbench`）。项目、会话列表、通知与文件树不持久化，加载时从宿主重新读取。
- `ModelInfo` 只带展示用字段，没有模型的 `reasoningEfforts` 元数据；推理强度选项由 `Composer` 固定三档。
- `/plan` 前缀识别是纯字符串匹配（小写、行首）；`/plan off` 之外的参数都当消息正文，不支持斜杠命令参数解析或补全。
- 计划评审卡只支持批准/拒绝，没有「继续计划并附反馈」的输入框（v1）；拒绝即拒绝，反馈字段仅命令行入口提供。
- 任务列表靠轮询 `/api/jobs`（任务页 2 秒一次），没有推送通道；只有成功拉取过才是 `jobsLoaded`，失败保留 `jobsError` 并显示在页面上。
- 排队与 steering 只做 API 调用：运行中排队的一轮没有自己的 SSE 流，页面要等下一次刷新历史才看到它；队列存在宿主进程内，store 不缓存。
- 模式契约没有拓扑编辑器，也不存节点/边结构；`organization` 只是执行语义。`./mode-draft` 不解析模式文件、不 import `@new-harness/mode`：服务端返回的 `mode` 本体是唯一草稿来源，本地只做形状检查，跨字段语义由 `/api/modes/validate` 裁决。
- 每个列表请求区分“还没拉过”与“拉到空列表”：会话有 `sessionsLoaded`/`sessionsError`，模式有 `modesLoaded`/`modesError`，模型有 `modelsLoaded`/`modelsError`，文件树有 `filesLoaded`/`filesError`，任务有 `jobsLoaded`/`jobsError`；失败不拿空数组冒充成功。
- `Project` 只投影宿主真实给过的字段：`branch`/`description` 是可选的，宿主没给就省略（状态栏不渲染空分支段）；`Session.createdAt` 同样可省略，缺失时不拿 `updatedAt` 顶替。

## Dev Note

本包只保留状态、线上协议类型与纯函数，React 组件在消费它的各 UI 包里。`./suggestions` 现在只有空态建议文案，其余数据全部从宿主 API 读取，没有本地样例数据可兜底；新增静态文案同样保持克制、只做非事实内容。`./mode-draft` 负责草稿 ↔ 模式文件的序列化与形状检查，草稿从服务端 `mode` 本体来；设置页编辑器不得再长第二个解析器，也不得把服务端的跨字段校验抄到客户端。
