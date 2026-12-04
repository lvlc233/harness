---
description: "Minimal LSP client: <home>/lsp.json servers, Content-Length framing, and tools for hover, definition, diagnostics, completion, references, rename, document symbols and workspace symbols with capability gating."
kind: "package-reference"
---

# @new-harness/lsp

English | [中文](README.zh.md)

## Summary

`@new-harness/lsp` starts language servers from `<home>/lsp.json` and exposes the requests an agent needs for daily editing: `lsp_hover`, `lsp_definition`, `lsp_diagnostics`, `lsp_completion`, `lsp_references`, `lsp_rename`, `lsp_document_symbols`, and `lsp_workspace_symbols`. It speaks JSON-RPC over stdio with `Content-Length` framing, performs `initialize`/`initialized`, sends `textDocument/didOpen` once per file per server, and routes files to servers by extension. Positions are 1-based at the tool boundary and 0-based on the wire. The server capabilities returned by `initialize` are recorded: the five broader tools report an explicit "not available" error and send no request when the server does not declare the matching capability (workspace symbols additionally only pick a server that declares `workspaceSymbolProvider`). `lsp_rename` returns the computed `WorkspaceEdit` as text and never modifies files.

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

Tools (all positions are 1-based `line`/`character`):

| tool | parameters | result |
|---|---|---|
| `lsp_hover` | `path`, `line`, `character` | hover text/markdown |
| `lsp_definition` | `path`, `line`, `character` | one `uri:line:character` per location |
| `lsp_diagnostics` | `path` | one line per diagnostic, or `no diagnostics` |
| `lsp_completion` | `path`, `line`, `character`, optional `triggerCharacter` | one line per item: `label [kind] — detail — documentation`; a trailing `(incomplete: the server may return more items)` line when the server marks the list partial |
| `lsp_references` | `path`, `line`, `character`, optional `includeDeclaration` (default `true`) | one `uri:line:character` per reference |
| `lsp_rename` | `path`, `line`, `character`, `newName` | one `uri:startLine:startChar-endLine:endChar → newText` per edit; edits are not applied |
| `lsp_document_symbols` | `path` | hierarchical `- name [kind] uri:line:character` lines, children indented two spaces, `detail` appended when present |
| `lsp_workspace_symbols` | `query` | `name [kind] uri:line:character` per symbol (uri only when the server gives no range) |

`triggerCharacter` is a single character; passing it sends `triggerKind: 2` with that character, omitting it sends `triggerKind: 1` (manual invoke). The completion tool description lists the trigger characters the configured servers declare.

Routing: an exact `extensions` match wins; a server entry without `extensions` is the catch-all and handles every file; when neither exists the tool fails with `no lsp server handles ".ext" (configured: …)` and no request is sent.

Capability gating: `lsp_completion` requires `completionProvider`, `lsp_references` requires `referencesProvider`, `lsp_rename` requires `renameProvider`, `lsp_document_symbols` requires `documentSymbolProvider`, and `lsp_workspace_symbols` requires `workspaceSymbolProvider`. When the server did not declare it, the call fails with `lsp server "<name>" does not support <method> (<capability> is not declared)` (workspace symbols: `no lsp server supports workspace/symbol (workspaceSymbolProvider is not declared by "<name>")`) and no request reaches the server. `lsp_hover`, `lsp_definition` and `lsp_diagnostics` keep their pre-existing behavior and are not gated.

## Understand the implementation

`loadLspConfig` accepts an array or `{ servers }` and validates names, commands, args, and extensions. Each server is spawned with pipes; stdout is parsed into frames by header length, stderr is forwarded. `initialize` stores the returned `capabilities`; `supports(key)` treats `true` and non-null objects as declared. Requests time out after 10 s. `open()` reads the file once and sends `didOpen` (deduplicated per path); the position-based tools reuse that URI. `readDiagnostics` waits up to 1.5 s for a `publishDiagnostics` notification. A path outside `cwd` is rejected before any server call.

Wire shapes: completion sends `textDocument/completion` with `context` (`triggerKind` plus `triggerCharacter`); references sends `textDocument/references` with `context.includeDeclaration`; rename sends `textDocument/rename` with `newName`; document symbols sends `textDocument/documentSymbol`; workspace symbols sends `workspace/symbol` with `{ query }`. The client declares the matching client capabilities in `initialize` (`completion.contextSupport`, `documentSymbol.hierarchicalDocumentSymbolSupport`, `workspace.symbol`, …).

Result normalization: completion accepts a `CompletionList` or a bare item array and maps item kinds to names (`method`, `keyword`, …), falling back to `kind-<n>`; locations accept `Location` and `LocationLink` (`targetUri` + `targetSelectionRange`/`targetRange`); `WorkspaceEdit` accepts both `documentChanges` (TextDocumentEdit) and `changes`, ignoring file create/rename/delete entries because they are not text edits; document symbols accept hierarchical `DocumentSymbol` (`range` + `children`) and flat `SymbolInformation` (`location`); workspace symbols accept a location with or without `range`. Multi-line `newText` is rendered with `\n` escapes so one edit stays on one line.

## Further Exploration

- [`@new-harness/mcp`](../../mcp/mcp/README.md) — another stdio JSON-RPC client, over line framing.
- [`@new-harness/tool-git`](../../git/tool-git/README.md) — repository context without a language server.

## Model Experience

### What the model sees

Eight tools with 1-based positions. Hover returns text/markdown; definition and references return `uri:line:character` lines; diagnostics return one line per issue or `no diagnostics`; completion returns `label [kind] — detail — docs` lines plus an explicit incomplete marker; rename returns the workspace edit as `uri:range → newText` lines with no file written; document symbols keep the tree; workspace symbols return symbol locations. Missing capabilities surface as tool errors naming the LSP method, so the model can stop calling that tool for that server.

### Token effect

Hover and diagnostics are bounded by the server; definition/references/workspace symbols are one line per location; completion is one line per item (documentation truncated to 80 characters); document symbols one line per node at its depth.

### KV Cache effect

None.

## Known Limitations and Deferred Work

- **No code actions, signature help, formatting, or prepareRename.** The five broad tools are completion, references, rename, document symbols and workspace symbols; the rest is deferred.
- **No pagination or partial-result tokens.** Results are returned whole; `CompletionList.isIncomplete` is surfaced as a marker, but the client never re-requests for the remainder, and `partialResultToken` is not used.
- **Rename is compute-only.** `lsp_rename` returns the edits and never writes files; the caller decides whether and how to apply them.
- **Hover/definition/diagnostics are not capability-gated.** They keep their earlier behavior (the server is always asked) so existing setups do not change; the five new tools are gated.
- **One server per file, first capable server for workspace symbols.** Files route by extension (a server without `extensions` is the catch-all; an unmatched extension is an error); workspace symbols go to the first server declaring `workspaceSymbolProvider`, with no cross-server merge.
- **No server lifecycle management.** A crashed server is not restarted.
- **No incremental sync.** Full `didOpen` only; edits after opening are not sent.
- **No workspace/didChangeWatchedFiles.** Diagnostics can be stale.
- **stdio only.** No socket or pipe transports.

## Dev Note

The client is deliberately narrow but no longer just "what is this symbol": it covers the requests an agent actually reaches for while editing. Capability gating is the contract that keeps it honest — a missing capability is reported, never papered over with an empty result, and `workspace/symbol` is not sent blind. The fake-server fixture (`tests/fixtures/fake-lsp.mjs`) records every received message to `--log <file>` and takes its capabilities from `--caps <file>`, so the tests assert both the exact wire params and the absence of a request when a capability is missing, without installing a real language server.
