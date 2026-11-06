# 仓库归属

用户于 2026-11-05 明确：G:/work/harness 是独立 Harness；G:/work/非线性对话 是现有作品集项目，非线性对话只是其中一个作品。作品集在 GitHub 的 agent-ui 名称与关系表达需要另行整理，不作为 Harness 的产品定位。

已迁入的核心包括 scripts/kernel、运行管理、CLI、HTTP 服务、终端执行、领域类型及测试。requirements.md 和 commitments.md 保留用户原始清单。原生服务的默认项目、配置和存储位置均以此仓库为根，不再依赖旧 ui 目录。

clients/web/reference 曾是从用户现有项目按文件复制的候选界面源码（运行工作面、权限选择与连接配置），它们依赖原工程的状态与组件，未能接成独立客户端。2026-11-06 随旧界面一并删除；Web 工作台改为在 Harness 内直接写对话式页面，不维护原 agent-ui，画布和非线性导航不搬入核心。

现有领域 types.ts 仍包含迁移时带入的讨论空间类型，运行协议仍有 boxId/workspaceId 兼容字段；这是尚待拆分的遗留，不代表 Harness 必须拥有画布语义。迁移不删除原作品或真实运行记录，不推送或重命名远端仓库。

运行事件 HostEvent 与审批/输入 RequestCard 已从 types.ts 原定义搬入 src/domain/protocol.ts。内核、运行管理、运行契约和终端客户端直接引用该协议；types.ts 仅兼容重导出。画布相关类型仍留在旧文件，不进入新协议模块。运行记录的 workspaceId/boxId 字段暂保留兼容，尚未完成命名迁移。

审批请求校验同步拆到 protocol-validation.ts，运行记录校验直接依赖它。旧 validation.ts 重导出同一 validRequest 函数供候选客户端使用，内核恢复路径不再加载画布导航或回复链接校验。
