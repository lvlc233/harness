---
description: "从 <home>/plugins/*.mjs 加载本地插件；每个导出 apply(ctx, { home })，可注册服务或工具。"
kind: "package-reference"
---

# @new-harness/plugin

[English](README.md) | 中文

## Summary

`@new-harness/plugin` 加载 `<home>/plugins/` 下的 `.mjs`/`.js` 文件，调用其 `apply(ctx, { home })` 导出。插件拿到完整 Cordis context，可以声明工具、注册服务或挂 effect。加载失败按插件记录，绝不让宿主启动失败。`PluginHost` 提供生命周期：`load()`、`reload(name)`、`disable(name)`、`enable(name)`。`apply` 返回 disposer 的插件可以干净卸载；返回 void 的只能依赖 context 释放。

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

`<home>/plugins/hello.mjs`：

```js
export function apply(ctx) {
  ctx.tools.declare({
    name: 'hello_plugin',
    description: 'Say hi',
    parameters: { type: 'object', properties: {} },
    execute: () => ({ content: 'hi from plugin' }),
  })
}
```

Scoped 工具：`apply(ctx, api)` 可以调用 `api.declareTool(agent, definition)`；`ctx.agents.each((agent) => ...)` 覆盖现有与后续 agent。`PluginHost` 会跟踪该声明，并在 reload/disable 时移除，即使插件本身不返回清理函数。

```text
import { loadPlugins } from '@new-harness/plugin'

const infos = await loadPlugins(ctx, { home })
```

## Understand the implementation

文件按名字排序，用带 cache-busting 查询的 file URL 导入。加载器接受具名 `apply` 或默认导出的函数，其它情况算错误。`apply` 可以返回 promise，按顺序 await。每个结果是 `{ name, path, error? }`；base 仍把 `plugins` 返回给宿主打印警告。

## Further Exploration

- [`@new-harness/base`](../../bundle/base/README.md)——`plugins` 选项与结果。
- [`@new-harness/sdk`](../../sdk/sdk/README.md)——不用插件的程序化嵌入。

## Model Experience

### What the model sees

只看到插件注册的东西——例如额外工具及其 schema。加载器本身不可见。

### Token effect

取决于插件；额外工具会把 schema 加进每次请求。

### KV Cache effect

取决于插件改了什么。

## Known Limitations and Deferred Work

- **任意代码。** 插件在进程内运行，拥有完整 context；没有沙箱。
- **没有清单、权限或依赖。** 版本来自导出的字符串。
- **每个插件有自己的作用域 fiber。** `apply` 拿到的 context 把服务读取委托给宿主 ctx，把 `on`/`once`/`effect`/`provide`/`accessor`/`mixin`/`use`/`inject` 绑到子 fiber。经这些成员做的注册会在禁用/重载/卸载时撤回，服务访问与没有作用域之前一致；context 之外的进程副作用（spawn 的进程、写下的文件、`setInterval` 定时器）不会被撤销。
- **干净卸载需要返回 disposer，除非用 `api.declareTool`。** 直接 `ctx.tools.declare` 不被 fiber 跟踪；`api.declareTool` 会。
- **重载是显式的。** `reload(name)` 重新 import；没有文件监听。
- **错误不致命。** 坏插件只会被报告，不修复、不重试。

## Dev Note

插件是宿主专属接线的逃生口，不必为此往核心里加包。把契约收在 `apply(ctx)`，加载器就没有自己的 API 需要版本化。
