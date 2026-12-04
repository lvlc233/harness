---
description: "Minimal MCP stdio client: read <home>/mcp.json, start servers, list tools, and expose them as namespaced harness tools."
kind: "package-reference"
---

# @new-harness/mcp

English | [中文](README.zh.md)

## Summary

`@new-harness/mcp` starts configured MCP servers over stdio, performs the `initialize` handshake, lists their tools, and declares each one as `<server>__<tool>` in the harness tool registry. Tool calls are forwarded with `tools/call`; text content becomes the tool result and `isError` is preserved. Only tools are supported.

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
// tools: fake__<toolName>
dispose()
```

## Understand the implementation

Each server is spawned with `stdio: ['pipe','pipe','pipe']`; stdout is read line by line as JSON-RPC 2.0, stderr is forwarded. Requests use incrementing ids and a 30 s timeout. After `initialize` the client sends `notifications/initialized` and calls `tools/list`. `tools/call` results are formatted from `content` entries: `text` is kept, other types become `[type]`. All pending requests reject when the process exits or the client closes.

## Further Exploration

- [`@new-harness/tools`](../../core/tools/README.md) — where the namespaced tools are declared.
- [`@new-harness/base`](../../bundle/base/README.md) — mounts MCP automatically from `<home>/mcp.json`.

## Model Experience

### What the model sees

Remote tools under `<server>__<tool>` names, with the server's descriptions and input schemas. Results are text content from the server.

### Token effect

Tool schemas from every connected server are included in each request.

### KV Cache effect

Adding or removing a server changes the tool list and the prefix.

## Known Limitations and Deferred Work

- **Tools and resources, nothing else.** Resources are surfaced as two extra tools per server (`<name>__list_resources`, `<name>__read_resource`); prompts, sampling, and notifications beyond initialization are not implemented.
- **No reconnection.** A crashed server leaves its tools failing until the harness restarts.
- **Line framing only.** No Content-Length framing; servers that require it will not work.
- **No per-server timeouts or concurrency limits.** One global 30 s request timeout.
- **Config is local JSON.** No discovery, env interpolation, or installer.
- **No schema validation.** The server's `inputSchema` is passed through as the tool schema.

## Dev Note

The client is intentionally small: enough to trust a local MCP server with tools, not enough to become an MCP platform. Configuration stays a file the user can read and edit.
