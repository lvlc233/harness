---
description: "持久化宿主设置：<home>/settings.json 里的 provider、model、preset、cwd，严格校验键名。"
kind: "package-reference"
---

# @new-harness/settings

[English](README.md) | 中文

## Summary

`@new-harness/settings` 读写 `<home>/settings.json`。只允许四个字符串键——`provider`、`model`、`preset`、`cwd`；未知键、非字符串值或损坏 JSON 都报错，而不是静默忽略。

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
import { loadSettings, saveSettings, unsetSetting } from '@new-harness/settings'

await saveSettings(home, { model: 'deepseek-chat', preset: 'coder' })
await loadSettings(home)
await unsetSetting(home, 'preset')
```

CLI：

```sh
npm run chat -- settings
npm run chat -- settings set model deepseek-chat
npm run chat -- settings unset preset
```

## Understand the implementation

`loadSettings` 在文件不存在时返回 `{}`。否则解析并校验：顶层必须是对象；每个键必须在 `SETTING_KEYS` 内；每个值必须是非空字符串。`saveSettings` 把 patch 合并到当前文件、校验结果、创建 home 目录并写 pretty JSON。`unsetSetting` 删除一个键并重写文件。CLI 把这些设置作为 `provider`、`model`、`preset`、`cwd` 的默认值；显式 flag 仍然优先。

## Further Exploration

- [`@new-harness/preset`](../../preset/preset/README.md)——设置引用的预设文件。
- [`@new-harness/home-paths`](../../util/home-paths/README.md)——home 的位置。

## Model Experience

### What the model sees

不直接看到；设置影响宿主选择哪个模型与 prompt。

### Token effect

间接，通过选中的 preset/model。

### KV Cache effect

改 `preset` 会改变 system prompt 前缀。

## Known Limitations and Deferred Work

- **只有四个键。** 没有工具策略、审批规则、MCP 列表或 UI 偏好。
- **严格解析。** 拼写错误会让命令失败，而不是被忽略。
- **没有 schema 版本。** 未来格式需要迁移。
- **没有锁。** 并发写可能丢更新。
- **不放密钥。** API key 仍在环境变量里。

## Dev Note

设置刻意严格：静默忽略拼错键的宿主配置，比拒绝启动更糟。这个包从不存凭据。
