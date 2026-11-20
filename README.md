# New

这个产品的名字叫New Harness，其核心观点在于，任何的Agent的组织模式和表现模式都应该由一个harness构建出来。

因此这个Harness首先要保证高质量的底层支持，以提供后续任何活动的可扩展性，其次是对模型组织方式和Agent harness表现的可扩展性、甚至是构建性，即通过这个harness可以及其快速的构建任意特化harness1能力。

当前可运行的是内核、七种组织方式和命令行入口。Web 工作台保留在 `old/`，不在这一版里。

## 运行

需要模型凭据。存储默认在 `.local/harness`，可用 `HARNESS_DIR` 或 `--dir` 覆盖。

```powershell
$env:HARNESS_PROVIDER="openai-responses"   # 或 openai-chat / anthropic
$env:HARNESS_MODEL="gpt-4o-mini"
$env:HARNESS_API_KEY="..."
$env:HARNESS_APPROVE="allow"               # 可选：write_file 的审批答复，allow 或 deny

npm run harness -- run "看一下这个项目"
npm run harness -- run "继续" --conversation <scopeId>
npm run harness -- resume <runId>
npm run harness -- fork <scopeId>
npm run harness -- list
npm run harness -- show <runId>
npm run harness -- audit <runId>
```

也可以 `npx tsx src/cli/cli.ts ...`，参数原样透传；`bin/harness.mjs` 是同一个入口。

## 存储

默认目录下四种文件，一行一条：

- `scopes.jsonl`：作用域实例。谁建的、用哪种组织方式、什么时候建的。
- `memory/session-<hash>.jsonl`：材料。每条带作用域、序号、runId、组织方式名字。
- `runs/<runId>.jsonl`：运行状态。created、running、waiting、cancelling 与终态；每条带 organization 和 scope。
- `activities/<runId>.jsonl`：活动。模型调用、工具调用，带起止时间与结果。

材料是组织方式私有的：换一个组织方式名字去续跑，或往同一段材料里再写，会被拒绝。

## 作用域与实例

作用域是一段材料的归属：`{ id, harness, organization, createdAt }`。

- `spawn(id?)` 建一个实例；`open(id)` 查一个；`instances()` 列出全部（带材料条数与运行次数）。
- `run(input)` 不给作用域就新建一个；给了就必须已存在，且属于当前 harness 定义与组织方式，否则拒绝。
- `fork(scopeId)` 把材料原样复制到新作用域，归属跟着来源走；运行记录不复制，所以分叉里没有旧的 run。
- 运行记录带 `scope`，续跑和审计不用再扫全部材料去找它。旧记录没有这个字段时退回扫描。

## 源码分层

```
contract ← kernel ← service ← cli
     ↑
   organizations / constitution / tools / providers / adapters
```

| 目录 | 职责 |
|---|---|
| `contract/` | 协议：运行、工具调用、记录与活动 |
| `kernel/` | Run 的状态机与记录端口 |
| `constitution/` | 构成：记忆、许可、组织方式各是什么形状 |
| `organizations/` | 组织方式的实现，自带材料、投影与协议编解码 |
| `tools/` | 工具绑定与调用调度 |
| `providers/` | 模型传输：连接、重试、SSE 分帧 |
| `adapters/` | 记忆、记录、活动的落盘实现 |
| `service/` | 组合根：把组织方式、记录与存储接成 harness |
| `cli/` | 命令入口 |

落位规则与依赖方向见 [AGENTS.md](AGENTS.md#源码分层)，由 `tests/boundary.test.ts` 守。

## 组织方式

| 名字 | 材料 | 模型 |
|---|---|---|
| 对话 | user / assistant / tool + 续接块 | 对话模型 + 工具 |
| 脚本 | 每步开始与完成 | 无 |
| 计划 | 计划、每步结果、答复 | 文本模型 |
| 流水线 | 各阶段产物 | 文本模型 |
| 采样 | 任务、候选、答案 | 文本模型 + 打分 |
| 辩论 | 任务、发言、结论 | 文本模型 |
| 编排 | 任务、分工、交付、答复 | 文本模型 + 子 harness |

## 边界

- 两个 harness 能对齐的只有三层：Run 的边界、工具调用协议、模型传输。
- 跨 harness 走 `Delegate`（[contract/delegate.ts](src/contract/delegate.ts)）：父给任务和 runId，子回 output；子的记录里带 `parent`。
- 审计不在执行路径里：记录自检归记录层，语义审计归组织方式库，结果不落盘。

## 还没有

- 跨进程的 respond、cancel、watch（现在只在本进程里有效）
- 流式输出
- 终端与沙箱：执行位置这一构成还没建，等有终端工具再接
- Web 工作台

## 开发

```powershell
npm run check
npm test
```

`old/` 是迁移前的完整副本，不参与编译；迁移完成前保留。
