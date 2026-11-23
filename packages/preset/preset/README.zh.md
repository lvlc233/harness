---
description: "系统提示词预设：存放在 <home>/presets/<name>.md，提供列表、读取、名字校验，缺失时明确报错。"
kind: "package-reference"
---

# @new-harness/preset

[English](README.md) | 中文

## Summary

`@new-harness/preset` 从 `<home>/presets/<name>.md` 读取系统提示词预设。`loadPresets(home)` 列出非空预设；`getPreset(home, name)` 返回一个，缺失时抛错并列出可用名字。预设名只允许字母、数字、点、下划线、短横线，且不能包含 `..`。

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

```text
import { getPreset, loadPresets } from '@new-harness/preset'

await loadPresets(home)        // [{ name: 'coder', content, path }]
const preset = await getPreset(home, 'coder')
```

CLI：

```sh
npm run chat -- --preset coder
```

## Understand the implementation

`loadPresets` 读 `.md` 文件、trim 内容、跳过空文件，其它扩展名忽略。`getPreset` 校验名字、读文件、拒绝空内容；`ENOENT` 时在错误里列出可用预设名。预设是纯文本：它替换默认 system prompt，不携带工具、模型或会话配置。

## Further Exploration

- [`@new-harness/base`](../../bundle/base/README.md)——把预设用作 `harness` system section。
- [`@new-harness/cli`](../../../apps/cli/README.md)——提供 `--preset`。

## Model Experience

### What the model sees

预设文本作为 system prompt，替代内置默认值。`AGENTS.md` 里的说明仍然在其后生效。

### Token effect

预设替换而不是追加默认 prompt。

### KV Cache effect

换预设会改变缓存前缀。

## Known Limitations and Deferred Work

- **只有文本。** 预设里没有模型、工具、温度或会话默认值。
- **整体替换。** 预设之间没有分层或继承。
- **没有 front matter。** 文件原样使用。
- **手动选择。** 没有按任务自动选预设。
- **没有列表命令。** 宿主可以调 `loadPresets`，但 CLI 还没有 `presets` 命令。

## Dev Note

这个包是文件读取器，不是 prompt 引擎。预设保持纯文本，宿主可以直接展示、diff、编辑，不需要 schema。
