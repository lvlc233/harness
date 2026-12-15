# 动作结果带入下一轮（创意分支 idea/action-result-quote）

## 是什么

每条成功的 `action` 执行留痕行多一个「带入下一轮」按钮。点击后把该动作的标题、id、回执和结果写成一段引用文本，追加到当前输入框草稿并聚焦输入框；是否发送由用户决定，不改模型历史，不发请求。

## 入口

- 打开：`http://127.0.0.1:4320/`，选中含成功 action 留痕的会话。
- 源码：`apps/studio/src/conversation/items/ActionLine.tsx`。
- 截图：`prototypes/action-result-quote/quote-shot.png`（会话由 `.harness/sessions/session-idea-action.jsonl` 夹具提供，夹具不提交）。

## 这一版验证什么

用户手势能把「上一轮动作结果」作为引用带回下一轮，而不是程序自动回灌。复用现有 `composerDraft` 与 `studio:focus-composer` 事件，没有新增宿主路由、事件或存储。

## 真实与边界

- 真实行为：点击按钮，草稿追加引用文本并聚焦输入框（已在构建后的 Studio 中用 CDP 验证，见截图）。
- 夹具：截图里的 `harness.notes.add` 结果是 `.harness` 下的测试会话夹具，不来自真实动作执行。
- 只覆盖成功动作（`status === 'done'` 且有回执或结果）；失败动作不提供引用。
- 引用是纯文本插入，不形成 message 上的结构化 attachment；用户可删改后再发送。

## 改动文件

- `apps/studio/src/conversation/items/ActionLine.tsx`：`actionQuote()` 与「带入下一轮」按钮。
- `prototypes/action-result-quote/HANDOFF.md`、`quote-shot.png`。
