---
description: "最小 MCP stdio 客户端：读取 <home>/mcp.json，启动服务器、列出工具并以命名空间暴露，同时用三个共享工具按 server 名访问 resources。"
kind: "package-reference"
---

# @new-harness/mcp

[English](README.md) | 中文

## Summary

`@new-harness/mcp` 通过 stdio 启动配置的 MCP 服务器，完成 `initialize` 握手，列出工具，并在 harness 工具注册表里把每个工具声明为 `<server>__<tool>`。工具调用转成 `tools/call`；文本内容成为工具结果，`isError` 保留。资源用三个**共享工具**暴露：`list_mcp_resources`、`list_mcp_resource_templates`、`read_mcp_resource`。每个都要求显式 `server` 参数，内容只在调用时向服务器读取；资源文本进工具结果，二进制只给长度说明、不内联 base64。配置了服务器时还会注册一个系统提示词段列出可见服务器名；没有服务器时既没有这三个工具，也没有该提示词段。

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

`<home>/mcp.json`：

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
// 工具：fake__<toolName>，另有共享的 list_mcp_resources / list_mcp_resource_templates / read_mcp_resource
dispose()
```

共享资源工具的用法（参数都要求 `server` 是 `mcp.json` 里的服务器名）：

```text
list_mcp_resources({ server: 'fake' })                       // 不带 cursor：收集全部分页
list_mcp_resources({ server: 'fake', cursor: 'page2' })      // 带 cursor：只取一页
list_mcp_resource_templates({ server: 'fake' })
read_mcp_resource({ server: 'fake', uri: 'mem://note' })
```

## Understand the implementation

每个服务器以 `stdio: ['pipe','pipe','pipe']` 启动；stdout 按行读 JSON-RPC 2.0，stderr 原样转发。请求使用递增 id 与 30 秒超时。`initialize` 后发送 `notifications/initialized`，再调用 `tools/list`。`tools/call` 的结果从 `content` 条目格式化：`text` 保留，其它类型变成 `[type]`。进程退出或客户端关闭时，所有挂起请求被拒绝。

资源走同一份连接：`McpClient.listResources(cursor?)`、`listResourceTemplates(cursor?)` 各返回一页（`nextCursor` 原样透传），`readResource(uri)` 返回结构化内容条目（`uri`、`mimeType`、`text` 或原始 `blob`）。三个共享工具在 `mountMcpTools()` 里注册一次，调用时按 `server` 名在已配置服务器里查找：未知名字在派发前报错；服务器启动失败时工具面不变、调用报出失败原因。结果渲染成 `MCP server: <name>` 加一段 JSON：文本、URI 与 MIME 原样保留，字符串值的 `blob` 换成 `[binary resource: <n> base64 characters, not inlined]`。

配置了服务器时还会调用 `ctx.context.registerSection()` 注册 `mcp-resources` 段（order 20），文本是可见服务器名的 JSON 数组加三个工具名；没有服务器时不注册。本包不声明对 `@new-harness/context` 的类型依赖，用 `ctx.get('context')` 取这个服务的最小结构：宿主没挂 context 服务时只注册工具，不写提示词段。

## Further Exploration

- [`@new-harness/tools`](../../core/tools/README.md)——命名空间工具在这里声明。
- [`@new-harness/base`](../../bundle/base/README.md)——从 `<home>/mcp.json` 自动挂载 MCP。

## Model Experience

### What the model sees

`<server>__<tool>` 形式的远程工具，带服务器的说明与 input schema。结果是服务器返回的文本内容。

配置了服务器时还有三个共享资源工具（`list_mcp_resources`、`list_mcp_resource_templates`、`read_mcp_resource`）与系统提示词里的 `MCP resource servers: ["fake"]` 段。资源列表与模板结果的形状是服务器返回的 JSON（`resources` / `resourceTemplates`），读取结果是 `contents` 数组；每条内容带 `uri` 与可选 `mimeType`，文本原样出现，二进制变成 `[binary resource: <n> base64 characters, not inlined]`。没有配置服务器时这几样都不出现。

### Token effect

每个已连接服务器的工具 schema 都会进入每次请求。三个共享资源工具各有一份固定 schema（都只带 `server`、可选 `cursor` 或 `uri`），服务器名段是短 JSON 数组。资源内容只在工具调用返回后进入历史。

### KV Cache effect

增删服务器会改变工具列表、提示词段与前缀；连接失败不改变工具面与提示词段。资源读取只在历史里追加结果，不改写已有内容。

## Known Limitations and Deferred Work

- **只有 tools 与 resources。** 资源用三个共享工具覆盖；prompts、sampling 与初始化之外的通知没有实现，也没有资源订阅或更新通知——要拿最新内容就再调用一次。
- **不重连。** 服务器崩溃或启动失败后，它的工具与资源调用会一直失败，直到重启 harness；启动失败的服务器不会出现在工具面上，但仍在提示词段与 `server` 名解析里（调用报失败原因）。
- **只支持按行分帧。** 不实现 Content-Length 分帧；依赖它的服务器无法工作。
- **没有按服务器的超时或并发限制。** 只有一个全局 30 秒请求超时。
- **配置是本地 JSON。** 没有发现、环境变量插值或安装器。
- **不校验 schema。** 服务器的 `inputSchema` 原样作为工具 schema；共享资源工具的参数是固定的，`server`/`uri`/`cursor` 只做非空字符串校验。
- **分页聚合有上限。** 不带 `cursor` 时最多收集 100 页，超过报错而不是无限翻页。
- **二进制不投影成图片或音频。** 工具结果里只有长度说明；`McpClient.readResource()` 的程序化调用方仍能拿到原始 base64。
- **系统提示词段依赖宿主挂 context 服务。** 没有 `ctx.context` 时只注册工具。
- **提示词段不跟随工具过滤。** 段里的服务器名单来自 `mcp.json` 的配置顺序；某个模式的 `toolFilter` / 节点 `tools.allow` 藏掉共享资源工具时，段仍会列出这些服务器。

## Dev Note

客户端刻意做小：够信任一个本地 MCP 服务器提供工具与资源，但不足以变成 MCP 平台。配置保持为用户可读可改的文件。`tests/mcp.spec.ts` 六条契约用真实 stdio 假 server 覆盖配置解析、tools/call、资源与模板分页、文本/二进制渲染、显式 `server`、未知与启动失败的服务器，以及没有服务器时工具与提示词段都不出现。
