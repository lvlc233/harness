# 仓库归属

用户于 2026-11-05 明确：G:/work/harness 是独立 Harness；G:/work/非线性对话 是现有作品集项目，非线性对话只是其中一个作品。作品集在 GitHub 的 agent-ui 名称不作为 Harness 的产品定位。

已迁入的核心包括模型与工具循环、运行管理、CLI、HTTP 服务、终端执行、协议类型及测试。源码按 `src/contract`、`src/shared`、`src/world`、`src/kernel`、`src/run`、`src/service`、`src/cli` 分层，依赖只能向下。分层判据与已定落位见 AGENTS.md。原生服务的默认项目、配置和存储位置均以此仓库为根，不再依赖旧 ui 目录。

`clients/web` 于 2026-11-06 与 2026-11-14 两次删除。2026-11-14 重新加入一个独立设计的 Web 工作台。主对话通过 `/api/harness` 创建会话、发起运行并读取运行记录。会话生命周期（创建、重命名、置顶、删除、分叉）由核心运行时管理。文件视图通过项目接口读取目录和预览文本。任务、洞察、扩展视图以及默认工作台的终端仍使用演示数据。运行事实归 Harness 服务所有。

工作台定义位于 `src/contract/workbench.ts`，指定主视图和面板。`/api/harness/workbenches` 创建并列出绑定到已有项目的工作台实例，实例保存在服务存储中。浏览器保存当前实例的选择。项目对话工作台复用真实对话和项目文件面板。

讨论空间与画布类型已从本仓库移除。迁移不删除原作品或真实运行记录，不推送或重命名远端仓库。

运行事件 HostEvent 与审批/输入 RequestCard 定义在 src/contract/protocol.ts；内核、运行管理、运行契约和终端客户端直接引用该协议。运行记录的 workspaceId/boxId 字段暂保留兼容，尚未完成命名迁移。

审批请求校验在 protocol-validation.ts，运行记录校验直接依赖它；画布导航与回复链接校验已随旧领域文件删除。
