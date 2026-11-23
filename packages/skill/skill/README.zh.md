---
description: "从 <home>/skills/*/SKILL.md 读取技能，注册 skill_list / skill_load，让模型按需拉取说明。"
kind: "package-reference"
---

# @new-harness/skill

[English](README.md) | 中文

## Summary

`@new-harness/skill` 发现 `<home>/skills/<name>/SKILL.md`，解析可选 front matter，并注册 `skill_list` 与 `skill_load`。技能正文不进 system prompt；模型先列清单，需要时再加载，空闲上下文保持小。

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
import { loadSkills, mountSkillTools } from '@new-harness/skill'

const skills = await loadSkills(join(home, 'skills'))
mountSkillTools(ctx, skills)
```

`SKILL.md` 可以带 front matter：

```text
---
name: pdf-tools
description: Use when handling PDFs
---

# PDF tools
...
```

模型看到的工具：

- `skill_list {}`——名字与说明；
- `skill_load { name }`——某个技能的正文。

## Understand the implementation

`loadSkills` 读取包含 `SKILL.md` 的子目录，把 `---` front matter 解析成 `key: value`，去掉引号；没有 `name` 用目录名，没有 `description` 用正文第一行。空文件跳过。重名保留排序后的第一个。`mountSkillTools` 用 name→skill 映射，正文作为工具文本返回。

## Further Exploration

- [`@new-harness/tools`](../../core/tools/README.md)——声明与执行。
- [`@new-harness/base`](../../bundle/base/README.md)——默认加载 `<home>/skills`。

## Model Experience

### What the model sees

两个工具。`skill_list` 返回紧凑索引；`skill_load` 把选中技能的完整正文作为 tool 结果返回。

### Token effect

只有加载过的技能进入上下文；索引每个技能一行。

### KV Cache effect

加载会追加一条 tool 消息；前缀保持稳定。

## Known Limitations and Deferred Work

- **不自动选择。** 模型必须自己 `skill_list` + `skill_load`；没有按任务排序。
- **front matter 很简单。** 只支持扁平 `key: value`，没有嵌套 YAML 或列表。
- **正文整体返回。** 没有分块或部分加载。
- **没有校验。** 未知键忽略；缺 description 时静默回退。
- **不执行。** 技能是文本；里面提到的工具必须已经存在。

## Dev Note

技能按需加载，而不是注册成 context section；这样安装很多技能也不会挤占每次 prompt。将来可以做预选器，但那属于本包之上。
