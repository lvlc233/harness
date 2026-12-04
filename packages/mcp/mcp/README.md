---
description: "Minimal MCP stdio client: read <home>/mcp.json, start servers, expose their tools as namespaced harness tools, and read resources through three shared tools selected by server name."
kind: "package-reference"
---

# @new-harness/mcp

English | [中文](README.zh.md)

## Summary

`@new-harness/mcp` starts configured MCP servers over stdio, performs the `initialize` handshake, lists their tools, and declares each one as `<server>__<tool>` in the harness tool registry. Tool calls are forwarded with `tools/call`; text content becomes the tool result and `isError` is preserved. Resources are surfaced through three **shared tools**: `list_mcp_resources`, `list_mcp_resource_templates` and `read_mcp_resource`. Each requires an explicit `server` argument and reads from the server only when called; resource text goes into the tool result, while binary contents are reported by size instead of inlining base64. With servers configured, a system-prompt section lists the visible server names; without any server, neither those three tools nor that section exist.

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

`<home>/mcp.json`:

```json
{
  "servers": [
    { "name": "fake", "command": "node", "args": ["server.mjs"] }
  ]
}
```

```text
import { mountMcpTools } from '@new-harness/mcp'

const dispose = await mountMcpTools(ctx, home)
// tools: fake__<toolName>, plus the shared list_mcp_resources / list_mcp_resource_templates / read_mcp_resource
dispose()
```

Shared resource tools (every call needs `server` to name an entry from `mcp.json`):

```text
list_mcp_resources({ server: 'fake' })                       // no cursor: collect every page
list_mcp_resources({ server: 'fake', cursor: 'page2' })      // with cursor: one page only
list_mcp_resource_templates({ server: 'fake' })
read_mcp_resource({ server: 'fake', uri: 'mem://note' })
```

## Understand the implementation

Each server is spawned with `stdio: ['pipe','pipe','pipe']`; stdout is read line by line as JSON-RPC 2.0, stderr is forwarded. Requests use incrementing ids and a 30 s timeout. After `initialize` the client sends `notifications/initialized` and calls `tools/list`. `tools/call` results are formatted from `content` entries: `text` is kept, other types become `[type]`. All pending requests reject when the process exits or the client closes.

Resources reuse the same connection: `McpClient.listResources(cursor?)` and `listResourceTemplates(cursor?)` each return one page (passing `nextCursor` through untouched), and `readResource(uri)` returns structured content entries (`uri`, `mimeType`, and `text` or the raw `blob`). The three shared tools are declared once in `mountMcpTools()` and resolve the `server` argument among the configured servers at call time: an unknown name fails before dispatch; a server that failed to start leaves the tool surface unchanged and makes the call report the failure reason. Results render as `MCP server: <name>` followed by JSON: text, URI and MIME stay intact, and any string-valued `blob` becomes `[binary resource: <n> base64 characters, not inlined]`.

With servers configured the mount also calls `ctx.context.registerSection()` for an `mcp-resources` section (order 20) whose text is the JSON array of visible server names plus the three tool names; without servers it registers nothing. The package does not declare a type dependency on `@new-harness/context`; it reads the minimal shape through `ctx.get('context')`, so a host without a context service gets the tools but no prompt section.

## Further Exploration

- [`@new-harness/tools`](../../core/tools/README.md) — where the namespaced tools are declared.
- [`@new-harness/base`](../../bundle/base/README.md) — mounts MCP automatically from `<home>/mcp.json`.

## Model Experience

### What the model sees

Remote tools under `<server>__<tool>` names, with the server's descriptions and input schemas. Results are text content from the server.

With servers configured it also sees three shared resource tools (`list_mcp_resources`, `list_mcp_resource_templates`, `read_mcp_resource`) and an `MCP resource servers: ["fake"]` section in the system prompt. Resource list and template results are the server's JSON (`resources` / `resourceTemplates`); a read returns a `contents` array where each entry keeps `uri` and an optional `mimeType`, text appears verbatim, and binary data becomes `[binary resource: <n> base64 characters, not inlined]`. None of this exists when no server is configured.

### Token effect

Tool schemas from every connected server are included in each request. The three shared resource tools add one fixed schema each (only `server` plus an optional `cursor` or `uri`), and the server-name section is a short JSON array. Resource content enters the history only after a tool call returns.

### KV Cache effect

Adding or removing a server changes the tool list, the prompt section and the prefix; a failed connection changes neither the tool surface nor the section. Reading a resource only appends a result to the history and never rewrites earlier content.

## Known Limitations and Deferred Work

- **Tools and resources, nothing else.** Resources are covered by three shared tools; prompts, sampling, and notifications beyond initialization are not implemented, and there are no resource subscriptions or update notifications — call list or read again for fresh content.
- **No reconnection.** After a server crashes or fails to start, its tools and resource calls keep failing until the harness restarts; a server that failed to start is absent from the tool surface but still appears in the prompt section and in `server` resolution (calls report the failure reason).
- **Line framing only.** No Content-Length framing; servers that require it will not work.
- **No per-server timeouts or concurrency limits.** One global 30 s request timeout.
- **Config is local JSON.** No discovery, env interpolation, or installer.
- **No schema validation.** The server's `inputSchema` is passed through as the tool schema; the shared resource tools use fixed schemas and only check that `server`/`uri`/`cursor` are non-empty strings.
- **Pagination aggregation is bounded.** Without a `cursor` at most 100 pages are collected; beyond that the call fails instead of looping forever.
- **Binary contents are not projected as images or audio.** Tool results carry only the size note; programmatic callers of `McpClient.readResource()` still get the raw base64.
- **The prompt section needs a host context service.** Without `ctx.context` only the tools are registered.
- **The prompt section ignores tool filters.** The server names come from `mcp.json` in configuration order; a mode's `toolFilter` or a node's `tools.allow` can hide the shared resource tools while the section still lists those servers.

## Dev Note

The client is intentionally small: enough to trust a local MCP server with tools and resources, not enough to become an MCP platform. Configuration stays a file the user can read and edit. The six contracts in `tests/mcp.spec.ts` drive a real stdio fake server through config parsing, `tools/call`, resource and template pagination, text/binary rendering, explicit `server`, unknown and failed servers, and the absence of tools and the prompt section when no server is configured.
