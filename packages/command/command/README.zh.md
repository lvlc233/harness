---
description: "从 <home>/commands/*.md 读取斜杠命令：加载模板、展开 $ARGUMENTS、按名字查找。"
kind: "package-reference"
---

# @new-harness/command

[English](README.md) | 中文

## Summary

`@new-harness/command` 从 `<home>/commands/<name>.md` 加载 prompt 模板。文件可选 front matter 提供 `description`；正文就是 prompt。`$ARGUMENTS` 会替换成用户输入；没有占位符时追加在末尾。命令是纯文件，不是代码。

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations](#known-limitations)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

`<home>/commands/review.md`：

```text
---
description: Review a file
---
Review $ARGUMENTS carefully.
```

```text
import { expandCommand, findCommand, loadCommands } from '@new-harness/command'

const commands = await loadCommands(home)
const command = findCommand(commands, 'review')
if (command !== undefined) console.log(expandCommand(command, 'src/a.ts'))
```

两侧各有一个不碰模板正文的入口：`listCommandSummaries(home)` 给出 `{ name, description }` 行给菜单用（`GET /api/commands`），`expandSlashText(home, text)` 从一条原始消息里认出 `/name args` 并给出 prompt——名字不是已定义命令时原样返回，因为 `/usr/bin` 是普通消息。

CLI：`/review src/a.ts`，`/commands` 列出全部；宿主在每条用户消息进轮之前调一次 `expandSlashText`。

## Understand the implementation

`loadCommands` 读 `.md` 文件，按安全规则校验名字，解析可选 `---` front matter，跳过空正文，按名字排序。`expandCommand` 替换所有 `$ARGUMENTS`；没有占位符时把非空参数追加到空行之后。`findCommand` 是线性查找。`listCommandSummaries` 就是 `loadCommands` 去掉 `template` 的投影；`expandSlashText` 每次调用都重读命令目录，所以放进去一个 `.md` 下一条消息就生效，不用重启。

## Further Exploration

- [`@new-harness/cli`](../../../apps/cli/README.md)——斜杠命令处理。

## Model Experience

### What the model sees

只看到展开后的 prompt，作为普通 user 消息；它不知道用了斜杠命令。

### Token effect

模板替代用户输入的文本；参数只出现一次。

### KV Cache effect

无。

## Known Limitations

- **只有文本模板。** 不能调用工具、脚本，除 `$ARGUMENTS` 外没有变量。
- **没有命名空间。** 命令名在每个 home 内全局。
- **不解析参数。** 名字之后的全部内容是一个字符串。
- **不校验未知占位符。** 其它 `$NAME` 原样保留。
- **手动发现。** 没有补全；靠 `/commands` 列出。

## Dev Note

命令是文件，用户不用重建 CLI 就能添加。包只负责解析与展开；CLI 决定何时识别斜杠命令。
