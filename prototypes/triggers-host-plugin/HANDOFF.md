# triggers 交接（宿主插件，快速原型）

文件变化时给当前会话投递一条 prompt，唤醒 Agent。状态只在当前 harness 进程内存里。

## 文件

- `plugin.json`：name `triggers`，version `0.1.0`，entry `index.mjs`，工具权限 `trigger_create` / `trigger_list` / `trigger_cancel`，services `[]`。
- `index.mjs`：`apply(ctx)`，声明三个工具，返回 disposer。
- `verify.mjs`：假宿主 + 真定时器的契约验证，覆盖正常路径与失败路径。
- `HANDOFF.md`：本文件。

## 怎么用

对 Agent 说「文件变了我唤醒你，改完 `src/app.ts` 回来看看」，Agent 会调：

```
trigger_create { path: "src/app.ts", prompt: "文件变了，读一遍 src/app.ts 并继续" }
```

之后该文件 `mtimeMs` 或 `size` 变化，约 2 秒去抖后当前会话收到一条用户消息：`content` 是 `prompt`，`source` 是 `trigger`，driver 照常被叫醒。查看 / 取消：

```
trigger_list {}
trigger_cancel { id: "trigger-0001" }
```

### 工具签名

| 工具 | 入参（additionalProperties false） | 返回 |
| --- | --- | --- |
| `trigger_create` | `{ path: string, prompt: string, pollSeconds?: number }` | 成功：JSON `{ id, path, prompt, agentId }`；`path` 是解析后的绝对路径；`pollSeconds` 缺省 1，范围 0.2–60。失败：`isError: true`，文本以 `trigger_create:` 开头 |
| `trigger_list` | `{}`（不接受字段） | 无 trigger 时 `(no triggers)`；否则 JSON 数组，按 `id` 升序，每项 `{ id, path, prompt, agentId, lastFiredAt, lastError, firedCount }` |
| `trigger_cancel` | `{ id: string }` | 成功：JSON `{ id, cancelled: true }`；找不到：`isError: true` |

`path` 相对当前工作目录：`context.cwd` 是非空字符串就用它，否则 `process.cwd()`。必须存在且是普通文件（符号链接跟到目标文件）。

### 触发语义

- 每个 trigger 一个 `setInterval`，按 `pollSeconds` 轮询 `statSync`；不用 `fs.watch`。
- 检测到 `mtimeMs` 或 `size` 与基线不同：立刻把基线更新为当前值，然后起 2 秒去抖定时器；窗口内再变化就重新计时，窗口结束时只投递一次。
- 投递：`ctx.agents.handleOf(agentId)` 取 handle，`handle.send({ content: prompt, source: 'trigger' })`。每次触发都重新取 handle。
- `firedCount`：触发尝试次数，含发送失败。`lastFiredAt`：最近一次尝试的 ISO 时间，未触发为 `null`。`lastError`：`null` 表示最近一次尝试成功；否则为最近一次失败原因，下一次成功投递后清空。
- 失败不静默：`handleOf` 不可用 / 抛错 / 返回 `undefined` / handle 没有 `send`、`send` 抛错、轮询 `statSync` 失败、文件不再是普通文件，都写进该 trigger 的 `lastError`，`trigger_list` 可查。
- `trigger_create` 时就校验 agent 与 handle，取不到直接返回 `isError`，不创建 trigger。
- id 形如 `trigger-0001`，取消后不复用。

## 边界

- 只在当前 harness 进程活着且插件处于加载状态时有效。进程重启、插件卸载或重载后全部 trigger 丢失。
- 只看 `mtimeMs` 和 `size`。同 mtimeMs 同 size 的改写（例如某些文件系统时间粒度内的等长写入）看不到；不看内容、不看 inode，不递归目录。
- 发送失败不重试：基线在检测到变化时已更新，要等下一次变化才会再触发；失败原因留在 `lastError`。
- 监听文件被删除后，轮询每次失败都写 `lastError`，定时器继续跑；文件回来且 stat 与基线不同会再次触发。
- 每个 trigger 独立轮询，没有全局数量上限。
- 卸载：`apply` 返回的 disposer 与 `ctx.effect` 清理走同一份，移除三个工具声明并清掉全部 `setInterval` / `setTimeout`，可重复调用。
- 目录名：核心 `validateManifest` 要求 `plugin.json` 的 `name` 与包目录名相等。本原型目录叫 `triggers-host-plugin`，装进 harness 时包目录必须叫 `triggers`（例如 `<home>/plugins/triggers/`）。

## 需要核心配合的点

- 插件用 `ctx.agents.handleOf(agentId)` 取 handle。核心已在 `packages/core/agent/src/index.ts:172` 提供（没有活跃 agent 时返回 `undefined`）。若宿主没有这个方法，`trigger_create` 返回 `trigger_create: ctx.agents.handleOf 不可用：宿主没有提供按 agentId 取 handle 的能力`。
- `ToolExecutionContext` 目前只有 `signal` 与 `agent`，没有 `cwd`。插件按运行时值读取：有字符串 `context.cwd` 就用，否则退回 `process.cwd()`。

## 如何验证

```
cd prototypes/triggers-host-plugin
node --check index.mjs
node verify.mjs
```

`verify.mjs` 用假 `ctx`（记录 `tools.declare`、`agents.handleOf`、`send` 调用）加真实定时器，约 18 秒，12 项检查全过：

- 三个工具声明、空列表返回 `(no triggers)`；
- 额外字段、文件不存在（含 ENOENT 原文）、目录、空 prompt、`pollSeconds` 越界或非数字、无 `agent`、取不到 handle 都返回 `isError`；
- `trigger_create` 返回 `{ id, path, prompt, agentId }`，列表初始字段正确；
- 无变化不投递；1.5 秒内的两次写入合并成一次投递，`content` / `source` 正确；
- `send` 抛错、触发时 handle 消失都写入 `lastError` 且列表可见；恢复后成功投递并清空 `lastError`；
- `trigger_cancel` 移除后不再投递；列表按 id 排序；dispose 后工具声明与定时器都清掉。

`plugin.json` 另用仓库的 `validateManifest(raw, 'triggers')` 跑过，返回 `name=triggers, version=0.1.0, tools=[trigger_create, trigger_list, trigger_cancel], services=[]`。

## 遗留问题

- 还没在真实 harness 插件宿主里加载跑过：要先把包目录按 `triggers` 名安装。`verify.mjs` 验证的是假宿主下的插件逻辑与定时行为。
- 失败不重试、重启不恢复、只监听 mtime/size：按当前契约如此。
