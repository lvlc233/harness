# 仓库归属

用户于 2026-11-05 明确：G:/work/harness 是独立 Harness；G:/work/非线性对话 是现有作品集项目，非线性对话只是其中一个作品。作品集在 GitHub 的 agent-ui 名称不作为 Harness 的产品定位。

分层判据见 AGENTS.md 的「源码分层」。当前 `src/` 提供 Run 协议（`contract/run.ts`）、Run 实现与落盘端口（`kernel/run.ts`）、Agent 组织方式（`loops/agent.ts`）和可装配能力（`capabilities/`）。依赖只能向下。

迁移前的参考代码保存在 `old/`，不参与编译。已经迁入新实现的重复代码会按职责移除，完整旧实现可通过 Git 历史回查。旧实现按 `contract`、`shared`、`world`、`kernel`、`run`、`service`、`cli` 七层组织，其中 `run` 层负责记录一次运行的事实。现在的 Run 内核位于 `kernel/run.ts`，模型与工具循环位于 `loops/`。

历史归属：`clients/web` 于 2026-11-06 与 2026-11-14 两次删除，2026-11-14 重新加入一个独立设计的 Web 工作台，随本次迁移整份移入 `old/clients/web`。讨论空间与画布类型已从本仓库移除。迁移不删除原作品或真实运行记录，不推送或重命名远端仓库。

用户授权从自己的作品集复制界面代码；原件保留，来源代码所带第三方归属仍须保留。
