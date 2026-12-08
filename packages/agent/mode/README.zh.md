---
description: "Agent 模式契约：能力类型、组织方式（single / tool-loop / sequence）与默认策略，从 <home>/modes/<id>.md 解析，供 loop 与 base 组装消费——没有 preset、skeleton、provider、模型名或工具名。"
kind: "package-reference"
---

# @new-harness/mode

[English](README.md) | 中文

## 概述

`@new-harness/mode` 定义 Agent 模式。模式是 Agent 运行时的**能力组织契约**：它只回答三件事——运行需要哪些能力*类型*、这些能力按什么方式组织（`single` / `tool-loop` / `sequence`）、默认受哪些策略约束。能力实现（provider）、某次运行选定的模型与工具、拓扑投影与数据都不属于模式。

包内置 `chat`、`react` 与 `plan-execute` 三种模式，解析并校验 `<home>/modes/<id>.md`，允许同名文件覆盖内置模式，并对未知字段失败关闭——包括旧的 `skeleton` / `nodes` / `model` / `tools` / `provider` 形状。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制](#known-limitations)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

### 加载会话要跑的模式

```ts
import { loadMode } from '@new-harness/mode'

const mode = await loadMode(home, 'react')
// { id: 'react', capabilities: {...}, organization: { kind: 'tool-loop' }, ... }
```

`loadMode(home, id)` 在 `<home>/modes/<id>.md` 存在时读文件（覆盖同 id 的内置模式），否则回落到内置模式。既不是内置、也没有文件的 id 直接报错——这里没有静默缺省；未指定模式时回落到 `react` 由 core bundle 的 `session` 行给出（`DEFAULT_MODE_ID`），组装层（`@new-harness/base`）只在恢复一个会话头没有 `mode` 的会话时报错。

### 写入与列出模式

```ts
import { formatMode, loadModes, writeMode } from '@new-harness/mode'

await writeMode(home, {
  id: 'review',
  description: '只读评审循环',
  prompt: 'Review the diff and report findings. Do not edit files.',
  capabilities: { model: { required: true }, tools: { required: false } },
  organization: { kind: 'tool-loop' },
})

const modes = await loadModes(home) // 同名文件覆盖内置，自定义文件追加
```

`formatMode(mode)` 返回精确的文件文本；`writeMode()` 先规范化并校验再落盘，因此写出的文件一定能被 `loadMode()` 读回。

### 不碰 I/O 的校验

```ts
import { assertOrganizationCapabilities, normalizeMode } from '@new-harness/mode'

const mode = normalizeMode(value) // 未知字段 / 坏形状直接抛错
assertOrganizationCapabilities(mode) // 组织方式要求的能力没声明时抛错
```

组装层与 loop 都会调用 `assertOrganizationCapabilities()`：`tool-loop` 没有 `tools` 能力、或 `single` 组织把 `tools` 声明为必需，都会在发出模型请求之前失败。

## 理解实现

### 分层

| 层 | 是否在本包 | 例子 |
|---|---|---|
| 能力类型（抽象契约） | 是 | `model`、`tools`、`approval`、`sandbox`、`memory`、`skills`、`mcp`、`attachments` |
| 组织方式（推进语义） | 是 | `single`、`tool-loop`、`sequence` |
| 默认策略 | 是 | `planning: true` |
| 能力实现（provider） | 否 | 已挂载的 LLM provider、工具注册表、sandbox provider |
| 绑定（某次运行的实现与参数） | 否 | `LoopBinding.route`、`LoopBinding.selection`、`LoopBinding.budget` |
| 拓扑投影 | 否 | 由组织方式派生出的可选控制状态图 |
| 数据 | 否 | 消息、事件、记录、产物 |

### 文件格式

`<home>/modes/<id>.md` 是 front matter 加正文 prompt：

```md
---
id: plan-execute
description: Sequence: one planning inference without tools, then a tool loop.
capabilities:
  model:
    required: true
  tools:
    required: false
organization:
  kind: sequence
  phases:
    - id: plan
      organization: single
    - id: execute
      organization: tool-loop
---

Plan before executing. The first phase is a single reasoning step without tools.
```

`parseMode()` / `normalizeMode()` 强制以下规则：

- 文件必须以 `---` 开头、再用 `---` 闭合 front matter；
- front matter 的键只能是 `id`、`description`、`capabilities`、`organization`、`policies`；正文才是 `prompt`（front matter 里写 `prompt:` 会被拒绝）；
- `id` 是小写 kebab-case，且必须与文件名一致；
- 能力键只能是上述八种类型，值是 `{ required: boolean }`——具体模型名或工具名会被当成未知能力/未知字段而失败；
- `organization` 是字符串（`single` / `tool-loop`）或 `{ kind: 'sequence', phases: [...] }`；sequence 阶段是 `{ id, organization }`，其中 `organization` 只能是 `single` / `tool-loop`；
- `policies` 目前只接受 `planning: boolean`；它是会话策略而不是内置模式的默认值，组装层会拒绝在没有任何 `tool-loop` 阶段的模式上开启它，因为 `exit_plan` 根本调不到。

### 内置模式

| id | 能力 | 组织方式 | 策略 |
|---|---|---|---|
| `chat` | `model` 必需 | `single` | — |
| `react`（缺省） | `model` 必需，`tools` 声明（可选） | `tool-loop` | — |
| `plan-execute` | `model` 必需，`tools` 声明（可选） | `sequence`：`plan` → `execute` | — |

## 进一步探索

- [`@new-harness/loop`](../loop/README.md) —— 执行 `single` / `tool-loop` / `sequence`，能力缺失时失败关闭。
- [`@new-harness/base`](../../bundle/base/README.md) —— 按 home 解析模式、写进会话头，并把 `mode.prompt` 追加进系统提示词。
- [`@new-harness/bundle-core`](../../bundle/core/README.md) —— `session` 行解析模式 id 并在 resume 时恢复。
- [docs/Philosophy.md](../../../docs/Philosophy.md#agent-模式) —— 本包实现的定义。

## 模型体验

模型看不到模式的结构。它看到的是模式 `prompt` 追加在系统提示词之后、组织方式允许的工具面（`single` 不声明任何工具；`tool-loop` 与 `plan-execute` 的 `execute` 阶段声明工具），以及 `planning` 策略激活时的计划策略段。请求里不出现 provider 名，也不出现模式 id。

## 已知限制

- **没有拓扑，也不执行图。** `organization` 是推进语义；哲学里的可选拓扑投影没有在这里建，也不存节点/边结构。
- **能力可用性只检查有 service 的部分。** loop 在运行时检查 `model`、`tools`、`attachments`、`approval`、`sandbox`；`memory`、`skills`、`mcp` 只有声明，因为运行时没有可查询的 service，组装层只核对它能看到的行/选项。
- **sequence 阶段有顺序、没有事务。** 任一阶段失败就是整轮失败，没有阶段级重试或回滚。
- **策略是缺省，不是覆盖。** `planning` 只给新会话定初始值；会话头里已经持久化的值优先。
- **没有热重载。** 模式文件在组装 harness 时读取；改动从下一次 `createHarness()` 生效。

## 开发备注

- `src/types.ts` —— 词汇（`AgentMode`、能力 id、组织方式）。
- `src/validate.ts` —— 校验的唯一实现；`normalizeMode()` 与 `assertOrganizationCapabilities()` 都是纯函数。
- `src/frontmatter.ts` —— 文件协议，基于 `yaml`。
- `src/builtins.ts` —— 三种内置模式，都是冻结常量。
- `src/store.ts` —— 文件 I/O（`loadMode`、`loadModes`、`writeMode`）、覆盖语义与 `id == 文件名` 规则。
- `tests/mode.spec.ts` —— 内置模式、文件格式、校验与覆盖/读写的契约测试。
