# Studio 体验演进

目标不是在对话框周围堆功能，也不是逐个演示场景修补。用户应该能给出目标、工作并非一直阻塞聊天、随时知道进了哪一步、参与决策、查看和修改真实成果。新能力要能被不同模式和插件重用。

## 一、实际使用障碍

沿一次完整工作审视产品：装好并连通宿主 → 准备材料与目标 → 选择或自动获得工作方式 → Agent 开始工作 → 用户切到另一件事、插入反馈或处理审批 → 找回工作、审阅文件、复盘和继续。

| 阶段 | 已核对的现状或问题 | 处理 |
|---|---|---|
| 开始工作 | 首页只暴露输入区，不易发现真实模式、工作区、扩展；首条附件入口不一致 | 已接入实际能力、首条附件 |
| 回来继续 | 摘要还没读消息时 messages=[]，侧栏曾隐藏旧会话；异步打开可能迟到覆盖新选择 | 用宿主 hasMessages 区分真正空会话与未读历史；拒绝过期选择 |
| 准备材料 | 文件树能看文件，却不能直接把路径带入表达 | 文件预览可显式引用路径到输入区；不假装上传内容 |
| 执行中协作 | 排队与 steer 真实可用，却只靠快捷键发现；迟来的回执可能清空用户刚写的新草稿 | 独立、可点击动作及真实回执；不清新草稿；队列收尾按宿主完整真实历史重放，而不是只保留第一轮 |
| 多任务 | 当前客户端知道 session waiting/running；host 的列表没有全局运行态，task/job 是会话作用域 | 先展示已观察到的真实状态；跨客户端需新增宿主事件/快照契约，不能宣称空白即全部完成 |
| 审阅 | 文件表面只读；Agent 产物、diff、审批与执行轨迹不形成完整验收闭环 | 建立真实产物注册、版本及来源；已有 git/snapshot 服务，扩展只读接口后接 UI |
| 可恢复性 | 单会话改名、固定及删除的客户端旧接口没有后端实现；草稿/上传跨会话隔离仍需验收 | 服务端明确支持后再开放管理动作；工作中的输入要按会话保留避免误发 |

验收要包含多个会话、刷新恢复、模型配置失败、任务等待/取消、长输出、附件、真实文件及桌面/窄屏/键盘操作。以生产 Studio、真实宿主和实际 API 作为验收对象；可用测试 provider 隔离外部费用，不把测试数据混进产品。

## 二、吸收成熟方案

重用交互思想，不照搬界面或把别人的产品归结为一个 UI 样式。

| 模式 | 对 Studio 的含义 | 真实底座及欠账 |
|---|---|---|
| [Dot](https://help.openai.com/en/articles/20001530-getting-started-with-your-dot)、[Codex Remote](https://developers.openai.com/blog/mastering-codex-remote-for-engineering) 的 Activity 及介入 | 正在进行、待我处理、已交付有共同入口，点进原工作 | store 已维护各会话流式状态和通知；需要宿主级持久活动快照及成果关系 |
| [Windsurf Cascade](https://docs.windsurf.com/pt-BR/windsurf/cascade/cascade) 的队列与继续调整 | 一边工作一边提交下一项、改变当前方向 | queue/steer 已有，不再隐藏在按键里 |
| [Gemini Deep Research](https://support.google.com/gemini/answer/15719111) 的计划调整、[Windsurf Plan](https://docs.windsurf.com/de/windsurf/cascade/modes) | 用户能澄清问题、修订计划，再真正执行 | plan 模式与 ask_user 工具存在；还需要真实问题 broker、版本化计划、恢复和决定回执 |
| [Muse](https://ai.meta.com/muse/)、[Notion Custom Agents](https://www.notion.com/help/custom-agents) 的持续职责 | 明确目标、触发条件、权限、预算、提醒范围；后台持续做 | goal 当前是单 home 记录，schedule 是一次性内存计时，必须补持久职责、暂停/恢复、重启补偿 |
| [Claude Cowork](https://support.claude.com/en/articles/13345190-get-started-with-claude-cowork)、[Cursor](https://cursor.com/blog/agent-best-practices) 的成果验收 | 文件/产物/改动可预览、定位反馈，回看产生它的运行 | 现有文件面和 tool-git、workspace-snapshot；补真实产物及变更读取、审批 |
| [Manus Wide Research](https://help.manus.im/en/articles/11960169-what-is-wide-research) 的并行工作 | 每个子工作项都有明确目标、真实状态和独立可验收的产出 | subagent/runtime已有；结束后仍需可追溯与独立重试、必要时隔离工作区 |

## 三、探索 New Harness 自己的能力

- **平行探索**：从已结束轮或轨迹特征片段定位原事件，选择合适的模式并派生真实会话，对比两路产出、行为标签、耗时及调用；共同前缀不重复展示。已有 `forkHarnessSession(id, atSeq)` 与 trace span seq。分叉不是撤销工作区副作用，运行有副作用的方案需要真实隔离。
- **工作经验沉淀**：从成功工作挑有意义的行为和纠正，保存为有证据来源的“方法样本”，生成可试用的 Skill 或模式候选，审视权限和差异后保留/取消。不自动污染正式配置。
- **可以召回的工作配方**：真实使用过的模式、插件表面和布局形成可复用的配方；再次执行同类工作从相同可用能力开始。现有 present/pin/UI plugin 体系是底座；缺少版本化配方与能力可用性校验。

## 交付顺序

优先打通工作进度、介入、成果验收的闭环，然后持久职责与并行工作，再将轨迹特征化连接到平行探索与经验沉淀。用户目标是产品能力与体验，不是射线式逐页面修补。每轮提交具备实际运行条件的代码和验收结果。视觉与 UX 可由独立设计团队重新审视整体信息架构和交互，本文不指定色彩、布局或视觉风格。
