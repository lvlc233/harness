# 平行试衣间 · HANDOFF

`@local/harness-compare`：Studio 里一个 `stage` 表面。同一句 prompt 用三套「模式 × 模型」在各自的临时会话里并排跑，回答、耗时、用量、错误都取宿主真实返回。

文件：`package.json`（清单）、`client.js`（插件 + 页面）、`styles.css`（全部 `hc-` 前缀的纸白样式）。

## 入口

装进宿主 `<home>/ui-plugins/harness-compare/` 后（本目录尚未装进 `.harness`），打开 Studio：

- Ctrl+K / ⌘K → 搜「平行试衣间」→ 打开 `plugin:compare` 舞台表面（插件行 id `compare`，标题「平行试衣间」）。
- 页面：顶部一张 prompt 卡 → 三列配置卡（A/B/C，各选模式与模型）→ 点「并排跑」。运行中按钮变成「停止」；跑完后主按钮变成「重跑」；「清空」中止并清掉输入与结果，保留三列选择。

## 看哪三处

1. **目录加载与默认分配**（`client.js` 的 `useEffect [dataNonce]`、`modelOptions`）
   - 打开表面即 `GET /api/modes` 与 `GET /api/models`，两个请求互不依赖，各自失败各自在列上方显示「读取失败：<原文> + 重试」。
   - 模式列表到达后三列依次领 `modes[0..2]`（不足三列循环）；模型下拉第一项是「默认（宿主默认模型）」，其余选项来自 `/api/models` 的 `providers[].models[]`（label 写作「端点 label · 模型 label」）。宿主没给 `providers` 时退回 `default + primaryRoutes` 的真实路由项。目录里没有的模型不会出现。
   - 模型留空 = 不调用 `/api/session/model`，由宿主决定。

2. **一次并排跑**（`runColumn` / `createSession` / `applySessionModel` / `readChatStream`）
   - 每列：`POST /api/session`（带 `{ mode }`，模式为「宿主默认」时不带 body）→ `{ sessionId }`；选了模型再 `POST /api/session/model`；最后 `POST /api/chat`，三列 `Promise.all` 并行。
   - 所有会话请求都带 `x-session-id`；页面 URL 里有 `?token=` 时一并附 `Authorization: Bearer`。
   - SSE 帧按空行切分：`delta.text` 追加正文；`error.message` 入错误列表（连续重复的只留一条）；`usage` 帧或 `done` 里带 `usage` 时记用量（`inputTokens/outputTokens/totalTokens` 或 `input/output/total`）；`done` 标记完成；`approval.command` 显示「等待宿主审批」。其余帧（`input`/`judge`/`tool`/`tool-result`/`present` 等）忽略。流结束没见到 `done` 时补一条错误「事件流在没有 done 事件的情况下结束。」。

3. **结果与收口**（`stopAll` / `clearAll` / `runRef` / `renderColumn`）
   - 每列结果区：本轮模式/模型、状态 pill（准备中/运行中/完成/出错/已中止）、耗时、正文（`<pre>` 纯文本换行）、错误原文（红色块）、用量、会话 id。
   - 数据缺失写「暂无」：耗时在建会话/设模型阶段就失败时为「暂无」，用量在事件流没带 usage 时为「暂无」。
   - `runRef` 是代数：停止、清空、卸载都会递增并 `abort()` 在飞请求；旧代数回来的任何增量/收口都被 `update` 丢弃。停止只把仍在跑/准备中的列改成「已中止」，已完成列保留。

## 用到的宿主端点

| 调用 | 请求 | 响应 |
| --- | --- | --- |
| 模式列表 | `GET /api/modes` | `{ modes: [{ id, description?, builtin, routable }] }` |
| 模型目录 | `GET /api/models` | `{ default: { provider, model }, primaryRoutes?, providers?: [{ id, label?, configured, models: [{ id, label? }] }] }` |
| 建临时会话 | `POST /api/session`，body `{ mode }`（可省），`content-type: application/json` | `{ sessionId }` |
| 设模型 | `POST /api/session/model`，头 `x-session-id: <sessionId>`，body `{ provider, model }` | `{ selection }` |
| 发消息 | `POST /api/chat`，头 `x-session-id: <sessionId>`，body `{ message }` | `text/event-stream`：`input`、`delta`、`error`、`done`（以及 `judge`/`tool`/`approval` 等） |

## 已知边界

- **用量**：当前宿主 `/api/chat` 的 SSE 不带 usage 帧，所以「用量」列显示「暂无」。真实 token 用量在 `GET /api/history` 的轮次 `inputTokens`/`outputTokens` 里，本插件不读它，也不估算。若事件流出现 `usage` 事件或 `done` 携带 `usage`，界面会直接显示。
- **审批**：本插件不代答审批。宿主发 `approval` 帧时只显示「等待宿主审批「command」；本列不自动代答，可点「停止」」；那一列会停在运行中，直到点停止或宿主那一轮结束。停止会断开 SSE，宿主 `onClose` 取消该轮。
- **临时会话不是隐形的**：`POST /api/session` 是宿主 `switchSession` 语义——新建的会话会进入 `/api/sessions` 与会话记录、并成为宿主 active 会话（三次建会话后 active 是最后一个）。它们不会被这个插件清理。三列共享同一工作区与权限；react 等模式会真实读写文件或跑命令。
- **状态寿命**：三列结果只活在组件状态里。关闭表面会中止在飞请求（宿主侧对应轮次按取消收尾）并丢失结果；重开是空态。
- **耗时口径**：从发出 `POST /api/chat` 到收到 `done` 或失败/中止的时间，不含建会话与设模型；不是供应商计时。
- **错误去重**：相邻两条相同 `error.message` 只显示一条（宿主会在监听器与 whenIdle 各报一次同一失败）。
- **模型选项**：未配置的端点在 `/api/models` 里若仍列出模型，会带「（端点未配置）」后缀并可选；选中后失败时显示宿主 `POST /api/session/model` 或调用时的原文。
- **回答呈现**：纯文本 `pre-wrap`，不渲染 Markdown。
- **认证**：只转发当前页面 URL 的 `?token=`；页面没有 token 时按宿主本机免鉴权方式请求，401 原文显示为「HTTP 401：unauthorized（请通过带 token 的地址打开工作台）」。
- **依赖**：只用 `window.fetch` 与 `api.React`/`api.h`，无第三方包。

## 验证记录

- `node --input-type=module --check < client.js` 通过；`package.json` JSON 解析通过；`npx tsc --noEmit` 退出码 0。
- 用仓库源码 `apps/hostd/src/bin.ts` 在临时 home 起了一个真实宿主（外加以 `llm.json` 声明的本地 OpenAI 兼容端点作为上游），用 jsdom 挂载 `client.js` 的 `render.compare` 实测：
  - 目录：模式下拉得到 `chat/plan/react` 并分配给三列；模型下拉得到「默认（deepseek-chat）+ 本地测试端点 · hc-model-a / hc-model-b」。
  - 成功路径：三列各建会话、设 `hc-model-a`、并行 `POST /api/chat` 读真实 SSE，三列显示「完成」、流式正文、耗时（毫秒级）、用量「暂无」、会话 id。
  - 默认模型（本机无 deepseek key）：三列「出错」，错误块是宿主原文 `llm provider "deepseek" ended with error: deepseek api key is missing…`，重复帧合并为一条。
  - 停止：慢流（`hc-model-b`）运行中点「停止」→ 三列「已中止」，部分正文冻结；4.5 秒后正文与耗时未被迟到帧改写。
  - 重跑：再点「重跑」三列跑完显示「完成」；「清空」后 textarea 为空、三列回到空态，运行按钮回到「并排跑」。
- 以上验证都在系统临时目录进行，没有写 `.harness`、没有装进 home、没有提交；grep 检查 `client.js` 中所有 `/api/` 调用即为上表五个端点。
