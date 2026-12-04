---
description: "最小 LSP 客户端：<home>/lsp.json 服务器、Content-Length 分帧，以及带能力门的 hover、definition、diagnostics、completion、references、rename、文档符号与工作区符号工具。"
kind: "package-reference"
---

# @new-harness/lsp

[English](README.md) | 中文

## Summary

`@new-harness/lsp` 从 `<home>/lsp.json` 启动语言服务器，把 agent 日常编辑需要的请求暴露成工具：`lsp_hover`、`lsp_definition`、`lsp_diagnostics`、`lsp_completion`、`lsp_references`、`lsp_rename`、`lsp_document_symbols`、`lsp_workspace_symbols`。它用 stdio 上的 JSON-RPC 与 `Content-Length` 分帧，执行 `initialize`/`initialized`，每个文件对每个服务器只发一次 `textDocument/didOpen`，并按扩展名路由到服务器。工具边界用 1-based 位置，wire 上用 0-based。`initialize` 返回的服务器能力会被记下来：五个广度工具在服务器没声明对应能力时直接报「不可用」且不发请求（workspaceSymbol 还会只挑声明了 `workspaceSymbolProvider` 的服务器）。`lsp_rename` 只把算出来的 `WorkspaceEdit` 当文本返回，从不改文件。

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

工具（位置都是 1-based 的 `line`/`character`）：

| 工具 | 参数 | 结果 |
|---|---|---|
| `lsp_hover` | `path`、`line`、`character` | hover 文本/markdown |
| `lsp_definition` | `path`、`line`、`character` | 每个位置一行 `uri:line:character` |
| `lsp_diagnostics` | `path` | 每个诊断一行，没有则 `no diagnostics` |
| `lsp_completion` | `path`、`line`、`character`、可选 `triggerCharacter` | 每项一行 `label [kind] — detail — documentation`；服务器标了部分结果时追加 `(incomplete: the server may return more items)` |
| `lsp_references` | `path`、`line`、`character`、可选 `includeDeclaration`（默认 `true`） | 每个引用一行 `uri:line:character` |
| `lsp_rename` | `path`、`line`、`character`、`newName` | 每条编辑一行 `uri:startLine:startChar-endLine:endChar → newText`；不落盘 |
| `lsp_document_symbols` | `path` | 带层级的 `- name [kind] uri:line:character`，子节点缩进两格，有 `detail` 时附在行尾 |
| `lsp_workspace_symbols` | `query` | 每个符号一行 `name [kind] uri:line:character`（服务器没给 range 时只有 uri） |

`triggerCharacter` 是单个字符：带上它时发 `triggerKind: 2` 与该字符，不带时发 `triggerKind: 1`（手动触发）。补全工具的说明里会列出已配置服务器声明的触发字符。

路由：`extensions` 精确匹配优先；没写 `extensions` 的服务器是兜底、负责所有文件；两者都没有时工具报 `no lsp server handles ".ext" (configured: …)`，不发请求。

能力门：`lsp_completion` 要求 `completionProvider`，`lsp_references` 要求 `referencesProvider`，`lsp_rename` 要求 `renameProvider`，`lsp_document_symbols` 要求 `documentSymbolProvider`，`lsp_workspace_symbols` 要求 `workspaceSymbolProvider`。服务器没声明时报 `lsp server "<name>" does not support <method> (<capability> is not declared)`（workspaceSymbol 是 `no lsp server supports workspace/symbol (workspaceSymbolProvider is not declared by "<name>")`），请求不会到达服务器。`lsp_hover`、`lsp_definition`、`lsp_diagnostics` 保持原行为，不受能力门限制。

## Understand the implementation

`loadLspConfig` 接受数组或 `{ servers }`，校验名字、命令、参数与扩展名。每个服务器用管道启动；stdout 按头部长度解析成帧，stderr 转发。`initialize` 的结果里保存 `capabilities`；`supports(key)` 把 `true` 与非空对象都算声明。请求 10 秒超时。`open()` 读一次文件并发 `didOpen`（按路径去重）；位置类工具复用该 URI。`readDiagnostics` 最多等 1.5 秒的 `publishDiagnostics` 通知。`cwd` 之外的路径在任何服务器调用前拒绝。

wire 形状：completion 发 `textDocument/completion`，带 `context`（`triggerKind` 与可选 `triggerCharacter`）；references 发 `textDocument/references`，带 `context.includeDeclaration`；rename 发 `textDocument/rename`，带 `newName`；documentSymbol 发 `textDocument/documentSymbol`；workspaceSymbol 发 `workspace/symbol`，参数 `{ query }`。客户端在 `initialize` 里声明对应的客户端能力（`completion.contextSupport`、`documentSymbol.hierarchicalDocumentSymbolSupport`、`workspace.symbol` 等）。

结果归一：completion 接受 `CompletionList` 或裸 item 数组，kind 映射成名字（`method`、`keyword`……），未知回落 `kind-<n>`；location 接受 `Location` 与 `LocationLink`（`targetUri` + `targetSelectionRange`/`targetRange`）；`WorkspaceEdit` 同时接受 `documentChanges`（TextDocumentEdit）与 `changes`，建/删/改名文件条目不是文本编辑、直接忽略；文档符号接受带层级的 `DocumentSymbol`（`range` + `children`）与扁平的 `SymbolInformation`（`location`）；工作区符号接受带或不带 `range` 的 location。多行 `newText` 用 `\n` 字面量渲染，保证一条编辑占一行。

## Further Exploration

- [`@new-harness/mcp`](../../mcp/mcp/README.md)——另一个 stdio JSON-RPC 客户端，按行分帧。
- [`@new-harness/tool-git`](../../git/tool-git/README.md)——不依赖语言服务器的仓库上下文。

## Model Experience

### What the model sees

八个 1-based 位置参数的工具。hover 返回文本/markdown；definition 与 references 返回 `uri:line:character` 行；diagnostics 每个问题一行或 `no diagnostics`；completion 返回 `label [kind] — detail — docs` 行并明确标注部分结果；rename 返回 `uri:range → newText` 行、不写文件；文档符号保留树；工作区符号返回符号位置。能力缺失变成点名 LSP 方法的工具错误，模型据此对这个服务器停止调用该工具。

### Token effect

hover 与诊断由服务器限制；definition/references/工作区符号每个位置一行；completion 每项一行（documentation 截断到 80 字符）；文档符号每个节点一行、按深度缩进。

### KV Cache effect

无。

## Known Limitations and Deferred Work

- **没有代码操作、签名帮助、格式化与 prepareRename。** 五个广度工具是补全、引用、重命名、文档符号与工作区符号，其余延期。
- **没有分页或部分结果 token。** 结果整批返回；`CompletionList.isIncomplete` 只作为标记暴露，客户端不会为剩余结果再请求，也不使用 `partialResultToken`。
- **rename 只算不改。** `lsp_rename` 只返回编辑，从不写文件；是否以及如何应用由调用方决定。
- **hover/definition/diagnostics 不受能力门限制。** 它们保持早期行为（总是问服务器），避免既有配置行为变化；五个新工具受门控。
- **一个文件一个服务器，工作区符号只问第一个有能力的服务器。** 文件按扩展名路由（没写 `extensions` 的服务器兜底；没有服务器负责的扩展名直接报错）；工作区符号发给第一个声明 `workspaceSymbolProvider` 的服务器，不做跨服务器合并。
- **不管服务器生命周期。** 崩溃后不重启。
- **没有增量同步。** 只发一次完整 `didOpen`；打开后的编辑不再发送。
- **没有 workspace/didChangeWatchedFiles。** 诊断可能过期。
- **只支持 stdio。** 没有 socket 或管道传输。

## Dev Note

客户端刻意保持窄，但不再只是「这个符号是什么」：它覆盖 agent 编辑时真正会用的请求。能力门是让它诚实的契约——缺能力就报出来，绝不用空结果糊过去，`workspace/symbol` 也不会盲发。假服务器夹具（`tests/fixtures/fake-lsp.mjs`）把收到的每条消息写进 `--log <file>`，能力从 `--caps <file>` 读取，所以测试既能断言 wire 上的精确参数，也能断言能力缺失时请求根本没发出，不需要安装真实语言服务器。
