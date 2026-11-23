---
description: "Minimal LSP client: <home>/lsp.json servers, Content-Length framing, lsp_hover, lsp_definition, lsp_diagnostics."
kind: "package-reference"
---

# @new-harness/lsp

English | [中文](README.zh.md)

## Summary

`@new-harness/lsp` starts language servers from `<home>/lsp.json` and exposes `lsp_hover`, `lsp_definition`, and `lsp_diagnostics`. It speaks JSON-RPC over stdio with `Content-Length` framing, performs `initialize`/`initialized`, sends `textDocument/didOpen` once per file, and routes files to servers by extension. Positions are 1-based at the tool boundary and 0-based on the wire.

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

`<home>/lsp.json`:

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

`loadLspConfig` accepts an array or `{ servers }` and validates names, commands, args, and extensions. Each server is spawned with pipes; stdout is parsed into frames by header length, stderr is forwarded. Requests time out after 10 s. `open()` reads the file once and sends `didOpen`; `hover`/`definition` reuse the URI. `readDiagnostics` waits up to 1.5 s for a `publishDiagnostics` notification. A path outside `cwd` is rejected before any server call.

## Further Exploration

- [`@new-harness/mcp`](../../mcp/mcp/README.md) — another stdio JSON-RPC client, over line framing.
- [`@new-harness/tool-git`](../../git/tool-git/README.md) — repository context without a language server.

## Model Experience

### What the model sees

Three tools with 1-based positions. Hover returns text/markdown; definition returns `uri:line:character`; diagnostics return one line per issue or `no diagnostics`.

### Token effect

Hover and diagnostics are bounded by the server; definition is one line per location.

### KV Cache effect

None.

## Known Limitations and Deferred Work

- **Only three requests.** No completion, rename, references, code actions, or formatting.
- **No server lifecycle management.** A crashed server is not restarted.
- **No incremental sync.** Full `didOpen` only; edits after opening are not sent.
- **No workspace/didChangeWatchedFiles.** Diagnostics can be stale.
- **No capability negotiation.** Tools are declared even if the server lacks support.
- **stdio only.** No socket or pipe transports.

## Dev Note

The client is deliberately narrow: enough for an agent to ask "what is this symbol" and "where is it defined", not a full editor backend. The fake-server test keeps protocol behavior verifiable without installing a language server.
