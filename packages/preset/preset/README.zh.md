---
description: "agent 模式预设：<home>/presets/<name>.md 可选 front matter 选择构成骨架、prompt、模型、工具 allow/deny、只读与最大步数。"
kind: "package-reference"
---

# @new-harness/preset

[English](README.md) | 中文

## Summary

`@new-harness/preset` 定义一个 **agent 模式**：构成骨架，加上 system prompt、可选的模型路由、工具 allow/deny、只读策略与最大步数。文件放在 `<home>/presets/<name>.md`；front matter 可选，旧的纯 prompt 预设仍然可用。base 组装时应用这个模式。

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

`<home>/presets/locked.md`：

```md
---
description: Read-only reviewer
model: deepseek-chat
readOnly: true
maxSteps: 4
sandboxDeny: [" rm ]
tools:
  allow: [read_file, list_dir, find_files, search_text]
---
You review code. Never modify files.
```

决策后按输出路由的模式：

```md
---
description: Gate, then act
skeleton:
  - id: gate
    gate:
      prompt: Decide whether tools are needed.
      routes:
        act: work
        answer: done
  - id: work
    react: {}
  - id: done
    stop: {}
---
You solve tasks. Follow the gate's conclusion.
```

节点按数组顺序执行。`gate` 按模型回复（大小写不敏感匹配 route key）跳转；`react` 是工具循环；`stop` 结束本轮；节点可以用 `next` 向前跳。跳转只能指向后面的节点，且所有节点必须可达——死节点与环都是加载错误。旧的简写（不带 `id` 的 `- think: "..."`、`- react: {}`）仍然可以解析，自动生成 id 并按数组顺序推进。

```text
import { getPreset, loadPresets } from '@new-harness/preset'

await loadPresets(home)        // mode definitions
const mode = await getPreset(home, 'locked')
```

CLI：

```sh
npm run chat -- --preset locked
```

内置四种模式：`react`、`think-gate`、`plan-execute`、`review-critic`。文件不存在时 `getPreset()` 与 `loadPresets()` 回落到内置定义；`<home>/presets/` 里的同名文件覆盖内置，`deletePreset()` 只删文件。`readPresetFile()` 会返回内置原文，编辑器可以从它开始改。

## Understand the implementation

front matter 用 YAML 解析并校验：`provider`/`model` 是非空字符串，`readOnly` 是布尔，`maxSteps` 是正整数，`tools` 接受 `allow`/`deny` 字符串数组与 `fallback`（`allow` 或 `deny`，默认 `deny`），`approval` 接受命令正则 `allow`/`deny` 数组。`skeleton` 是非空的节点数组：每项可带 `id`（省略时生成 `step1`、`step2`……）、一个节点键，以及可选的公共字段 `next`、`provider`、`model`、`tools: { allow?, deny? }`、`maxSteps`。`think` 的值是非空 prompt；`gate` 的值是 `{ prompt, routes }`，routes 的值必须是非空字符串；`react` 与 `stop` 不接受选项。未知节点键、重复 id、跳到未知或更靠前的节点、不可达节点、非数组或空数组，都在加载时报错并带字段路径。省略 `skeleton` 等价于一个 `react` 节点，纯 prompt 预设行为不变。front matter 之后的正文是 system prompt，不能为空。`base` 组装时使用它的 prompt；没有显式 route 时用它选模型；安装 `readOnlyToolPolicy()` 和/或 `createToolPolicy()`；过滤模型看到的工具 schema；在宿主回调之前安装 preset 审批规则；把 `maxSteps` 与骨架的阶段序列传给 loop。没有 front matter 的预设只贡献 prompt，保持旧契约。loop 每个 turn 按顺序跑阶段；`think` 步不向模型提供工具，并把自己的 prompt 追加到该步 system 文本。

## Further Exploration

- [`@new-harness/tool-policy`](../../policy/tools/README.md)——`readOnly` 与 `tools` 使用的守卫。
- [`@new-harness/base`](../../bundle/base/README.md)——应用模式。
- [`@new-harness/cli`](../../../apps/cli/README.md)——`--preset` 选择模式。

## Model Experience

### What the model sees

模式的 system prompt，以及只通过 allow/deny 策略的工具 schema。只读模式仍可调读取类工具；变更类调用返回 `blocked by policy`。

### Token effect

prompt 长度随模式变化；工具更少意味着 schema 更少。`maxSteps` 限制工具循环。

### KV Cache effect

切换模式会改变 system prompt 与工具列表，前缀随之改变。

## Known Limitations and Deferred Work

- **一个 harness 一个模式。** 不能运行时切换；换模式要新建 harness。
- **没有按模式的审批 provider。** `approval.allow` / `deny` 配置已挂载的 `ctx.approval` 策略；provider 本身仍是宿主策略。
- **没有按模式的插件或技能。** 那些仍对整个 home 生效。
- **没有预设继承。** 模式不能扩展另一个模式。
- **只校验名字。** 工具名拼错只会在调用时变成被拦截或缺失，不会提前报错。

## Dev Note

预设以前只是文本。现在它拥有最小可用的模式定义，却没有引入第二套注册表：同一个文件选择 prompt、模型、工具与步数预算，这正是“同一 harness、不同 agent 体验”所需的单位。
