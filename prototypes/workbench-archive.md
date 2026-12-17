# 工作台原型 · 创意小队归档

> 日期：2026-12-17  
> 分支：`idea/answer-provenance`  
> 范围：快速原型模式；把灵感 Top10 里选中的 6 个做成可运行、可点、有真实接口支撑的第一版。  
> 用途：给后续团队做深挖、转正或产品化时查来源、入口、改动和边界。

## 1. 灵感来源与取舍

灵感 Top10（按重要性）：

1. 可评测性原语（本次未实现）
2. Harness 自造器官闭环（本次实现原型）
3. 任务专用界面（本次实现原型）
4. 平行试衣间（本次实现原型）
5. 配方生态（本次未实现）
6. 事件触发器 + 守护模式（本次实现原型）
7. 待我处理收件箱（本次未实现）
8. 开工前报价 + 自主度滑杆（本次未实现）
9. 人机共写同一份内容（本次实现原型）
10. 插件工坊（本次实现原型）

本次按用户选择只做 2、3、4、6、9、10；其余仍停留在灵感清单，不在本归档的实现范围内。

## 2. 六个创意各自的落点

### 2 · Harness 自造器官闭环（候选 → 试穿/保留 → 丢弃/回滚）

- **宿主工具**：`prototypes/organ-forge-host-plugin/index.mjs` 的 `forge_organ`。
  - 只给 `title/description/body`：写一张说明卡 UI 候选。
  - 给 `id + client`（完整 ESM 源码，默认导出 `apply(api)` 返回 `{ render: { [id]: component } }`）：写真实自定义界面；可选 `styles` 写 `styles.css`。
  - 候选写 `<home>/ui-plugin-candidates/<id>/`，不动 live 插件目录；写入后用 `node --check` 验语法，失败删除候选并回 `isError`。
- **用户试穿 / 保留 / 丢弃 / 回滚**：在「插件工坊」里完成，见第 10 条；保留后 Studio 热加载出新表面，移除已安装插件即回滚。
- **边界**：`client` 只验语法，不验逻辑/行为；候选不会自动安装；保留前建议在工坊里打开试看。

### 3 · 任务专用界面（插件贡献可投影状态）

- **核心缝**：`packages/interaction/present/src/index.ts`
  - `PresentService.registerOwner(owner)` 动态注册状态 owner（校验 id 非空且不重复、至少一种形态），返回 disposer。
  - 状态 id 同时是壳里的表面 id；插件状态用 `plugin:<rowId>`，由同一 UI 插件行声明的表面来画。
- **任务工作台插件对**：
  - `prototypes/task-board-host-plugin`：注册状态 `plugin:task-board`，`forms: ['inline','focused']`，`lifetime: 'session'`，提供 ambient 一行。
  - `prototypes/task-board-ui-plugin`：row id `task-board`，表面 `plugin:task-board`；读取 `/api/tasks`、`/api/jobs`、`/api/subagents` 以及（有则取）上下文审计步数，展示任务工作台；可手动在命令中心打开，也可由 Agent 写 `<present>` 带上屏。
- **边界**：状态 owner 注册时不校验壳里是否有对应表面；壳找不到会显示明确的“不支持/没有画它的组件”行。工作台目前展示当前会话/当前任务汇总，不是每个任务一个独立实例。

### 4 · 平行试衣间（同一 prompt，多套 Harness 配置并排跑）

- **文件**：`prototypes/harness-compare-ui-plugin/`（row id `compare`，slot `stage`，标题「平行试衣间」）。
- **真实端点**：
  - `GET /api/modes`、`GET /api/models` 填下拉。
  - `POST /api/session`（body `{ mode, workspace: "isolated" }`）为每列建独立临时会话 + 独立工作区副本。
  - `POST /api/session/model`（`x-session-id` 头）应用模型。
  - `POST /api/chat`（`x-session-id` 头）读真实 SSE：`delta`/`error`/`approval`/`done`。
  - `POST /api/history`（实为 `GET /api/history`，`x-session-id` 头）在 SSE 不带 usage 时读该列最近一轮真实 `inputTokens/outputTokens`；读不到显示「暂无」，读取失败写入该列 `usageError`。
  - `POST /api/session/delete` 清理临时会话；`POST /api/session` 用来把 active 切回开跑前会话。
- **行为**：
  - 三列并行；`runSeq` 代数防迟到帧覆盖，停止/清空会 abort。
  - 运行状态/结果存在表面组件外（`kept` 盒子），关闭表面不中止在飞请求、不丢结果，重开还在。
  - 开跑前记下原 active 会话，每列建好后切回；清理按钮删除临时会话和对应工作区副本。
- **边界**：
  - 隔离副本跳过 `node_modules`、`.git`、`.harness`、`.harness.candidates`、`tmp`、`dist`、`vendor`、`review-log`、`.codex`、`.workbuddy`、`.local`；依赖构建类命令在副本里可能跑不了。
  - 副本目录在系统临时目录 `<tmp>/new-harness-isolated/<pid>-<rand>/iso-*`；正常删除会话/清空/宿主关闭会清；宿主崩溃可能留下旧进程目录。
  - 当前环境默认 `deepseek` 的 key 缺失：测到的是真实错误展示路径；选已配置的 `opencode` 端点可做成功路径验证。
  - 每列会留一条临时会话，直到用户点「清理临时会话」；若某列被切为 active 则删除会 409 并显示原因。
  - 一个表面内最多三列，列数写死；这不是通用评测框架。

### 6 · 事件触发器 + 守护模式

- **宿主插件**：`prototypes/triggers-host-plugin`（`triggers`）。
  - 工具：`trigger_create { path, prompt, pollSeconds? }`、`trigger_list {}`、`trigger_cancel { id }`。
  - 行为：1 秒（可配 0.2–60s）轮询普通文件 `mtimeMs`/`size`；变化更新基线并 2 秒去抖；去抖结束调 `ctx.agents.handleOf(liveAgent.id).send({ content: prompt, source: 'trigger' })` 唤醒会话。
  - 持久化：按会话写 `<home>/triggers/<sessionId>.json`；重启后插件等主 agent 出现，按 `sessionId` 找回活着的 agent 并重建定时器；文件变化发生在停机期间会在恢复后的下一次轮询补触发。
  - `ctx.recordViews.register('triggers', () => ({ triggers, restoreError }))` 给表面读；`ctx.present.registerOwner` 注册 `plugin:triggers`（inline/focused + ambient 一行）。
- **UI**：`prototypes/triggers-ui-plugin`（row id `triggers`，标题「守护触发器」）展示快照与 restoreError，不负责创建/取消。
- **验证脚本**：`prototypes/triggers-host-plugin/verify.mjs`（假宿主 + 真定时器 12 项）；另用临时 home 模拟重启验证落盘→新 agent 收到投递。
- **边界**：只支持单文件 mtime/size 轮询，无 fs.watch/inotify，无多文件 glob，无重试/退避；定时器只在当前进程；跨进程/多 home 并发未处理；会话或 agent 不在时写 `lastError`。

### 9 · 人机共写同一份内容（引用 / 批注带入下一轮）

- **核心 UI 状态**：`packages/client-ui/core/src/types.ts` 新增 `ComposerQuote`；`store.ts` 新增 `composerQuotes`、`addQuote({label,text})`、`removeQuote(id)`；发送消息（普通/首条/运行中排队/注入/回答提问）时把引用拼成 `[用户引用]` 段附在正文后，发送后清空。
- **输入区**：`apps/studio/src/conversation/Composer.tsx` 渲染引用 chips（标签 + 摘要 + 移除），新增 `composer-quotes` / `composer-quote*` 样式。
- **消息入口**：
  - `AssistantMessage.tsx` 底部「引用这条」：若有选中文字取选中，否则整条回复；加入输入区并 `studio:focus-composer` 聚焦。
  - `ToolActivity.tsx` 输出区「带入下一轮」：将该工具输出加入引用 chip。
- **边界**：引用状态只活在当前浏览器页面（zustand），刷新丢失；引用只是用户手势带入，不会自动回灌模型；批注没有独立持久化条目，用户备注写在正文里一起发。

### 10 · 插件工坊（候选器官的试穿 / 保留 / 丢弃 / 移除）

- **宿主路由**（`apps/hostd/src/hostd.ts`，需 token 时走 `authorized`）：
  - `GET /api/ui-plugins/workshop` → `{ installed, candidates }`
  - `POST /api/ui-plugins/workshop/forge` `{ title, description?, body? }` → 写候选并返回 `{ id, title, description, createdAt, candidate }`
  - `POST /api/ui-plugins/workshop/keep` `{ id }` → 候选移到 `<home>/ui-plugins/<id>`（热加载）
  - `POST /api/ui-plugins/workshop/discard` `{ id }` → 删候选
  - `POST /api/ui-plugins/workshop/remove` `{ id }` → 删已安装 UI 插件（工坊列表里的 id 是目录名）
- **UI 插件**：`prototypes/harness-workshop-ui-plugin`（row id `workshop`，标题「插件工坊」）：创建表单、候选列表（试穿保留/丢弃）、已安装列表（移除）、真实错误展示、空态与加载失败重试。
- **与造器官工具的衔接**：`forge_organ` 写同一 `<home>/ui-plugin-candidates/<id>/` 目录布局，工坊直接列出并试穿/丢弃。
- **边界**：路由直接写文件（无事务/哈希校验），是快速原型；已安装列表会列出 home 下所有合法 UI 插件（包括原本已有的 context-audit、ideas 等），移除操作按目录名执行；旧候选/插件重复 id 会覆盖安装目标（keep 先 rm 目标再 rename）。

## 3. 核心与包改动清单

| 文件 | 改动 |
|---|---|
| `packages/interaction/present/src/index.ts` | 动态 `registerOwner`；owner 列表可变、重复 id 拒绝、至少一种 form |
| `packages/core/agent/src/index.ts` | `AgentRegistry.handleOf(id)` 返回 AgentHandle 供插件投递（事件触发） |
| `packages/host/sessions/src/index.ts` | `SessionTarget.workspace?: 'isolated'`；`remove(sessionId)` 释放并移除非 active 会话 |
| `packages/host/api/src/index.ts` | 会话路由支持 `workspace: "isolated"`；新增 `POST /api/session/delete` 与 `deleteSession` 选项 |
| `apps/hostd/src/hostd.ts` | 工坊路由；`deleteSession` 实现（文件+lease+capability record）；隔离工作区复制、启动清理、关闭/清空清理、按会话映射副本；`build` 支持隔离 cwd |
| `packages/client-ui/core/src/types.ts` / `store.ts` | `ComposerQuote`、`composerQuotes`、`addQuote/removeQuote`、发送时拼接 `[用户引用]` |
| `apps/studio/src/conversation/Composer.tsx` | 引用 chips、移除、与附件并列渲染 |
| `apps/studio/src/conversation/items/AssistantMessage.tsx` | 「引用这条」（选区优先/整条） |
| `apps/studio/src/conversation/items/ToolActivity.tsx` | 工具输出「带入下一轮」 |
| `apps/studio/src/styles/conversation.css` | `.composer-quotes` / `.composer-quote*` 样式 |
| `packages/plugin/plugin/src/record-views.ts` | 给 `RecordViews` 补 JSDoc（先前 `npm run check` 的导出门禁缺项） |
| `docs/项目架构.md` | 更新会话路由（delete、workspace: isolated）与删除能力说明 |

## 4. 原型文件与本地安装布局

源码（已入库，均在 `prototypes/`）：

- 宿主插件：`task-board-host-plugin`、`organ-forge-host-plugin`、`triggers-host-plugin`
- UI 插件：`task-board-ui-plugin`、`harness-compare-ui-plugin`、`harness-workshop-ui-plugin`、`triggers-ui-plugin`
- 交接与演示：`workbench-handoff.md`、`workbench-demo.md`、本归档

本地 `.harness`（gitignore，不随提交保留）：

- 宿主插件：`.harness/plugins/{organ-forge,task-board,triggers}/`（context-audit 是此前的既有插件）
- UI 插件：`.harness/ui-plugins/{task-board,harness-compare,harness-workshop,triggers}/`（加上既有的 `context-audit`、`ideas`）

重新安装/同步方式（本地）：

```powershell
# UI 插件：复制源码到 home/ui-plugins/<name>
Copy-Item prototypes\task-board-ui-plugin\* .harness\ui-plugins\task-board\ -Force
Copy-Item prototypes\harness-compare-ui-plugin\* .harness\ui-plugins\harness-compare\ -Force
Copy-Item prototypes\harness-workshop-ui-plugin\* .harness\ui-plugins\harness-workshop\ -Force
Copy-Item prototypes\triggers-ui-plugin\* .harness\ui-plugins\triggers\ -Force

# 宿主插件：通过 hostd API 安装（先移除旧同名再安装）
POST http://127.0.0.1:4195/api/plugins/install  body { "path": "G:\\work\\harness\\prototypes\\organ-forge-host-plugin" }
POST http://127.0.0.1:4195/api/plugins/install  body { "path": "G:\\work\\harness\\prototypes\\task-board-host-plugin" }
POST http://127.0.0.1:4195/api/plugins/install  body { "path": "G:\\work\\harness\\prototypes\\triggers-host-plugin" }
```

启动命令：

```powershell
npx tsx apps/hostd/src/bin.ts --port 4195 --home .harness --cwd .
$env:HARNESS_DIST='G:\work\harness\apps\studio\dist'; npx tsx apps/web/src/bin.ts --port 4320 --home .harness --cwd .
# 打开 http://127.0.0.1:4320/ ，Ctrl+K 搜：插件工坊 / 平行试衣间 / 任务工作台 / 守护触发器
```

## 5. 提交记录

| 提交 | 内容 | 状态 |
|---|---|---|
| `57098b9d` | 工作台原型——平行试衣间、插件工坊、动态 present 与引用带入 | 已推送到 `origin/idea/answer-provenance` |
| `5f8fc25f` | 工作台原型补完——真实用量、可关闭后台运行、触发器持久化与自定义器官 | 已推送 |
| `a762f7ad` | 单会话删除与隔离工作区会话，平行试衣间可清理临时列并切回原会话 | 已推送到 `origin/idea/answer-provenance` |
| 本归档提交 `affe860f` | 工作台原型创意小队归档 | 已推送到 `origin/idea/answer-provenance` |

## 6. 验证记录

- `npm run check`：通过（`tsc --noEmit` + 导出 JSDoc 门禁）。
- `npm test`：1598 pass / 7 skipped / 0 fail（共 1605，耗时约 78s，2026-12-17 运行）。
- `prototypes/triggers-host-plugin/verify.mjs`：12 项通过（错误入参、文件校验、轮询、去抖合并、发送失败、恢复、取消、排序、dispose）。
- 额外脚本验证：
  - `tmp/trigger-restart-test.mjs`（已删/临时）：触发器落盘 → 新 ctx 新 agent 同 sessionId → 改文件后收到 `{content, source:'trigger'}`。
  - `tmp/forge-test.mjs`（临时）：`forge_organ` 自定义 client + styles 写成候选；坏语法删除候选并 `isError`；缺 id 报错。
  - 真实 hostd API：`POST /api/session {mode:"chat", workspace:"isolated"}` → 系统临时副本含 `apps`、不含 `node_modules`；切回原会话；`POST /api/session/delete` 删除副本与会话文件；删当前会话返回 409。
  - 无头浏览器（Edge）：打开「平行试衣间」→ 输入 prompt → 并排跑 → 三列分别显示真实错误（默认 deepseek 缺 key）与「暂无」用量 → 会话列表 541 → 点「清理临时会话」→ 538，无 notice 错误。
- 演示脚本：`prototypes/workbench-demo.md` 四条 case（工坊、平行试衣间、守护触发器、人机共写）。

## 7. 深挖与转正建议（按现在事实列缺口）

1. **补契约测试**：`session/delete`（忙碌 409、当前 409、文件/lease/capability 清理）、`workspace: isolated`（cp 失败/清理/排除规则）、present `registerOwner` 动态注册/注销、quote 发送拼接，目前主要靠手工/浏览器/临时脚本验证。
2. **隔离工作区产品化**：副本 cwd 不落会话头，重启后隔离会话回到主 cwd；排除 `node_modules` 导致依赖命令不可用；崩溃可能留下旧临时目录；可考虑 worktree/overlay/快照来替代整目录复制。
3. **单会话删除**：仅支持非 active、非 busy；UI 还没有会话右键删除入口；clearSessions 与 deleteSession 的 capability 结算/租约清理需测试覆盖。
4. **平行试衣间**：列数固定 3；成功路径需配置可用 LLM 后跑通；无结果持久化（刷新页面丢）；审批帧只提示不代答；清理按钮之外无自动清理策略。
5. **触发器**：只轮询 mtime/size；无多文件/目录监听、无重试/退避、无跨进程去重；触发时找不到活 agent 只写 lastError；`restoreError` 只暴露在 record view，不出现于 toast。
6. **造器官 / 工坊**：候选保留/安装走直接文件操作无事务；`node --check` 只保证语法；候选没有版本、哈希、权限声明校验；工坊 UI 只造说明卡模板，真实界面目前要 Agent 给 `client` 源码。
7. **present 插件状态**：owner 注册不校验壳表面；插件卸载后旧 present 记录仍指向失效表面（壳显示不支持）；`plugin:triggers` 当前只是注册了 owner，尚未验证模型能否在目录里发现并主动 present（目录会进 system prompt，但未接真实成功用例）。
8. **人机共写**：引用只在内存；没有独立批注持久化；`[用户引用]` 是简单拼接文本，无防注入/引用转义策略；只对 assistant/tool 输出提供入口，user 消息无反向引用。
9. **分支/推送**：`57098b9d`、`5f8fc25f`、`a762f7ad`、归档提交 `affe860f` 均已推到 `origin/idea/answer-provenance`；本归档之后的新提交以 `git status -sb` 为准。

## 8. 给下一位接手者的最短路径

1. `git log --oneline -6` 看三笔提交 + 本归档提交。
2. 读 `prototypes/workbench-handoff.md`（当前行为与边界），再读 `prototypes/workbench-demo.md`（四条演示 case）。
3. 启动 hostd/web（见上），按 demo case 走一遍；检查 `.harness/plugins` / `.harness/ui-plugins` 同步是否最新。
4. 从第 7 节的缺口按优先级挑一条做正式化；改核心时保持核心不出现具体插件 id、通用缝走 present/recordViews/host-api。
5. 原型仍归快速原型工作室；用户说“转正/保留”后再按 HANDOFF 交接给基础工程或严格产品工作室。
