# 工作台原型包（快速原型，待创始人拍板）

## 是什么

把选中的 6 个灵感做成一个能打开、能点的第一版。核心缝只加通用能力，不出现具体插件 id。

## 入口

- 打开 `http://127.0.0.1:4320/`，Ctrl+K 搜索：
  - **插件工坊**（`@local/harness-workshop`）：造一个候选界面，试穿（保留）或丢弃；已安装列表可移除。对应「造器官 / 插件工坊」。
  - **平行试衣间**（`@local/harness-compare`）：同一句 prompt，三列 模式 × 模型 在独立临时会话并行真实运行，对比回答、耗时、用量。对应「平行试衣间」。
  - **任务工作台**（`@local/task-board`）：插件提供的工作界面；Agent 用 `<present>` 投 `plugin:task-board` 可按 inline/focused/ambient 投影，也可手动打开。对应「任务专用界面」。
  - **守护触发器**（`@local/triggers-board`）：查看文件触发快照；Agent 用 `trigger_create` 建触发器（文件变化后自动发 prompt 唤醒当前会话）。对应「事件触发器 + 守护模式」。
- 对话里助手回复下「引用这条」、工具输出「带入下一轮」：选中/带入的文字成为输入区引用 chip，随下一句一起发出。对应「人机共写同一份内容」。
- 宿主插件 `organ-forge` 的 `forge_organ` 工具会把候选 UI 界面写进 `<home>/ui-plugin-candidates/`，在插件工坊试穿/丢弃。

## 哪些是真的

- 引用、工坊候选/保留/丢弃/移除、平行跑、任务工作台、触发器、present 状态注册都走真实接口与真实进程内/文件状态，不用示例数据。
- 平行试衣间的用量：当前 `/api/chat` SSE 不带 usage 帧，显示「暂无」，不估算。
- 触发器只在当前 harness 进程活着时有效，重启丢失；只轮询文件 mtime/size。
- 候选器官目前只生成「一张卡」的 UI 插件模板，不是任意代码生成。

## 新增与改动

- 核心：`packages/interaction/present`（`registerOwner` 动态状态 owner）、`packages/core/agent`（`handleOf`）、`apps/hostd`（`/api/ui-plugins/workshop*` 通用工坊路由）、`packages/client-ui/core` + `apps/studio`（输入区引用、消息/工具带入下一轮）、`packages/plugin/plugin`（RecordViews JSDoc）。
- 原型：`prototypes/task-board-host-plugin`、`task-board-ui-plugin`、`harness-compare-ui-plugin`、`harness-workshop-ui-plugin`、`organ-forge-host-plugin`、`triggers-host-plugin`、`triggers-ui-plugin`。
