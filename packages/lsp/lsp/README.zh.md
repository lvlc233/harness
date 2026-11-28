---
description: "最小 LSP 客户端：<home>/lsp.json 服务器、Content-Length 分帧、lsp_hover、lsp_definition、lsp_diagnostics。"
kind: "package-reference"
---

# @new-harness/lsp

[English](README.md) | 中文

## Summary

`@new-harness/lsp` 从 `<home>/lsp.json` 启动语言服务器，暴露 `lsp_hover`、`lsp_definition`、`lsp_diagnostics`。它用 stdio 上的 JSON-RPC 与 `Content-Length` 分帧，执行 `initialize`/`initialized`，每个文件只发一次 `textDocument/didOpen`，并按扩展名路由到服务器。工具边界用 1-based 位置，wire 上用 0-based。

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

`<home>/lsp.json`：

```json
{
  "servers": [
    { "name": "ts", "command": "typescript-language-server", "args": ["--stdio"], "extensions": [".ts", ".tsx"] }
  ]
}
```

```text
import { mountLspTools } from '@new-harness/lsp'

const dispose = await mountLspTools(ctx, { home, cwd })
dispose()
```

## Understand the implementation

`loadLspConfig` 接受数组或 `{ servers }`，校验名字、命令、参数与扩展名。每个服务器用管道启动；stdout 按头部长度解析成帧，stderr 转发。请求 10 秒超时。`open()` 读一次文件并发 `didOpen`；`hover`/`definition` 复用 URI。`readDiagnostics` 最多等 1.5 秒的 `publishDiagnostics` 通知。`cwd` 之外的路径在任何服务器调用前拒绝。

## Further Exploration

- [`@new-harness/mcp`](../../mcp/mcp/README.md)——另一个 stdio JSON-RPC 客户端，按行分帧。
- [`@new-harness/tool-git`](../../git/tool-git/README.md)——不依赖语言服务器的仓库上下文。

## Model Experience

### What the model sees

三个 1-based 位置参数的工具。hover 返回文本/markdown；definition 返回 `uri:line:character`；diagnostics 每个问题一行，没有则 `no diagnostics`。

### Token effect

hover 与诊断由服务器限制；definition 每个位置一行。

### KV Cache effect

无。

## Known Limitations and Deferred Work

- **只有三个请求。** 没有补全、重命名、引用、代码操作或格式化。
- **不管服务器生命周期。** 崩溃后不重启。
- **没有增量同步。** 只发一次完整 `didOpen`；打开后的编辑不再发送。
- **没有 workspace/didChangeWatchedFiles。** 诊断可能过期。
- **不协商能力。** 即使服务器不支持也声明这些工具。
- **只支持 stdio。** 没有 socket 或管道传输。

## Dev Note

客户端刻意很窄：够 agent 问“这个符号是什么”“定义在哪”，不是完整编辑器后端。假服务器测试让协议行为不装语言服务器也能验证。
