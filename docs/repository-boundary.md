# 仓库归属

用户于 2026-11-05 明确：G:/work/harness 是独立 Harness；G:/work/非线性对话 是现有作品集项目，非线性对话只是其中一个作品。作品集在 GitHub 的 agent-ui 名称不作为 Harness 的产品定位。

分层判据见 AGENTS.md 的「源码分层」。当前 `src/` 提供 Run 协议（`contract/run.ts`）、Run 实现与落盘端口（`kernel/run.ts`）、Agent 组织方式（`loops/agent.ts`）和可装配能力（`capabilities/`）。依赖只能向下。

迁移前的完整实现——模型与工具循环、运行管理、CLI、HTTP 服务、Web 工作台、终端执行及对应测试——原样保存在 `old/`，不参与编译。它按 `contract`、`shared`、`world`、`kernel`、`run`、`service`、`cli` 七层组织，其中 `run` 层是当时"一次运行的事实"层；现在的 `kernel/run.ts` 是它的重写，内核从 `run` 层提到了 `kernel`，原来的组织方式（模型与工具循环）移出了内核。

历史归属：`clients/web` 于 2026-11-06 与 2026-11-14 两次删除，2026-11-14 重新加入一个独立设计的 Web 工作台，随本次迁移整份移入 `old/clients/web`。讨论空间与画布类型已从本仓库移除。迁移不删除原作品或真实运行记录，不推送或重命名远端仓库。

用户授权从自己的作品集复制界面代码；原件保留，来源代码所带第三方归属仍须保留。
