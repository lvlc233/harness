# 回答依据可追溯（创意分支 idea/answer-provenance）

## 是什么

助手回复的段落 / 列表项可以点击查看依据：依据取这条回复之前连续执行过的那组工具卡（来自同一轮，用户消息或上一条助手消息会截断）。只有一个工具时直接滚到并展开该工具卡；多个时在回复下方列出工具记录，每条可「查看结果」或（工具指向文件时）「打开文件」。不做语义匹配、不猜哪句话来自哪条结果。

## 入口

- 打开：`http://127.0.0.1:4320/`，选一个带工具调用的会话。
- 源码：`apps/studio/src/conversation/Timeline.tsx`、`Markdown.tsx`、`items/AssistantMessage.tsx`、`items/ToolActivity.tsx`、`src/styles/conversation.css`。
- 截图：`prototypes/answer-provenance/provenance-panel.png`。

## 这一版验证什么

用已有 record 投影出「这条回复之前连续执行过的工具」，不新增存储。用户点回复里的段落就能跳到对应工具结果，必要时直接打开文件；工具卡可展开定位。没有工具前置依据的回复不显示入口。

## 真实与边界

- 已验证：单来源时点段落直接展开并滚到工具卡；双来源时展开依据列表；点击「查看结果」展开指定工具卡。
- 截图用的 `session-idea-provenance` 会话是 `.harness/sessions` 下的本地夹具，不提交；`read_file` 的内容也是夹具里的文本。
- 归属粒度是**回复级**（这条回复之前连续的工具集合），不是逐句语义归属；同一回复里所有段落共享这组依据。点段落不会声称「这句来自 package.json」。
- 只取工具卡作为依据；action、present、附件不作为依据入口。
- 依据列表随聊天时间线记录，不持久化，不改 record 格式。

## 改动文件

- `apps/studio/src/conversation/Markdown.tsx`：段落 / 列表项可点，追加「依据」入口。
- `apps/studio/src/conversation/Timeline.tsx`：按消息顺序算每条助手消息前的连续工具卡。
- `apps/studio/src/conversation/items/AssistantMessage.tsx`：依据列表、查看结果、打开文件。
- `apps/studio/src/conversation/items/ToolActivity.tsx`：响应 `studio:reveal-tool`，展开并滚动到工具卡。
- `apps/studio/src/styles/conversation.css`：依据入口与列表样式。
- `prototypes/answer-provenance/HANDOFF.md`、`provenance-panel.png`。
