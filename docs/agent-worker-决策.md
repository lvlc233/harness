# Agent worker 拆分决策

这份文档记录“是否把 agent 从 hostd 拆成独立 worker”的决策，不排期。当前选择是**先拆工具执行边界，模型循环暂留 hostd**；完整 agent worker 是更大的候选重构，留待后续决定。

## 当前事实

- hostd 目前同时拥有：record/session/capability/authority、模型循环、工具执行。
- capability handler 已有 OS 沙箱；但 agent 的 shell/文件工具仍在 hostd 进程里，与 live 同权限。
- 只加 ACL/OS 账户无法拒绝“hostd 自己”；要么拆进程，要么工具执行走沙箱。

## 选项 A：只拆工具执行（当前选择）

- hostd 保留模型循环、record/session/capability/authority。
- shell/文件/代码执行进入受限执行域（AppContainer/Landlock/受限 token），只读 live、只写 candidates。
- 模型循环通过工具接口调用沙箱。
- 优点：改动小；先拿到真实写边界；TUI/CLI/web 的会话/流式基本不动。
- 代价：hostd 仍有模型循环；将来多 agent/远程 agent 的边界不如全拆干净。
- 验收：agent shell 写 live 失败、写 candidates 成功；文件工具写 live 失败；读 live/正常命令成功；失败可见。

## 选项 B：拆整个 agent worker（未选择）

- hostd 只做 record/session/capability/authority/live 写。
- agent worker 跑模型循环 + 工具，沙箱只读 live、只写 candidates，通过本地 RPC 与 hostd 交互。
- 优点：边界最干净；agent 整体不可信；可崩溃隔离/限制资源；hostd 变纯内核。
- 代价：模型流式、工具、审批、取消、TUI/CLI/web 接线全部改成 RPC；session/record 读写要重新分层；工作量大。
- 触发条件：需要多 agent/远程 agent、agent 整体不可信、或工具沙箱仍无法覆盖足够副作用时，再评估。
- 不是当前实现；不声称已完成。

## 共同不变量

- live/current/supervisor 的写权限只在 hostd/supervisor。
- agent 只能写 candidates。
- 工具执行失败/拒绝必须可见，不折算成功。
- 不引入 Docker；用 OS 受限 token/沙箱。

## 当前状态

- 选择 A；具体实现是 tool-shell/fs 的沙箱与路径边界。
- 选项 B 保留在本文件，等后续决定；没有排期。

## 工具执行 worker 的前置：workspace 模型

实现 A 时发现一个比 worker 本身更前置的问题：**live 和 agent 工作区现在是同一个 repo。**

当前 shell sandbox 的能力是：

- `workspace-write`：root 内的 cwd 可写；
- `read-only`：root 内也不能写。

它表达不了“读 live、只写 candidates”，因为 live 和 workspace 是同一棵树。于是工具 worker 会遇到：

- 如果 root=repo：shell 能写 live，边界不成立；
- 如果 root=candidates：正常 `npm test`/build 的 cwd 在 candidates 外，命令被拒绝；
- 如果 root=read-only：agent 不能构建候选；
- 如果每次复制整个 workspace 到 candidates：安全，但正常用户任务写不到 live workspace。

所以必须先定 workspace 模型：

1. **候选 worktree（推荐）**
   - agent 的自我修改任务在完整候选 worktree 里做；live 只读。
   - 普通用户任务仍在 live workspace。
   - 需要区分“任务作用域”，并把 tool worker 的 cwd/root 指向候选 worktree。
2. **只读 shell + 文件工具写 candidates**
   - shell 不能在 live 构建/测试；只能读。
   - 简单，但正常编码任务会残废。
3. **接受工具级边界**
   - 不做 worker；只约定，不绝对。

没有这个决定，工具 worker 做出来也会在“正常构建”和“写不坏 live”之间二选一。

## 需要决定

- 选 1（候选 worktree）还是 2（只读 shell）？
- 选 1 时，任务作用域由谁判定（用户/模式/能力），候选 worktree 从哪来（git worktree/目录复制）。
- 选 2 时，接受“agent 不能在 live 里跑会写文件的命令”。

