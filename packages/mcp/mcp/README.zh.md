---
description: "最小 MCP stdio 客户端：读取 <home>/mcp.json，启动服务器、列出工具，并以命名空间工具暴露。"
kind: "package-reference"
---

# @new-harness/mcp

[English](README.md) | 中文

## Summary

`@new-harness/mcp` 通过 stdio 启动配置的 MCP 服务器，完成 `initialize` 握手，列出工具，并在 harness 工具注册表里把每个工具声明为 `<server>__<tool>`。工具调用转成 `tools/call`；文本内容成为工具结果，`isError` 保留。只支持 tools。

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
// tools: fake__<toolName>
dispose()
```

## Understand the implementation

每个服务器以 `stdio: ['pipe','pipe','pipe']` 启动；stdout 按行读 JSON-RPC 2.0，stderr 原样转发。请求使用递增 id 与 30 秒超时。`initialize` 后发送 `notifications/initialized`，再调用 `tools/list`。`tools/call` 的结果从 `content` 条目格式化：`text` 保留，其它类型变成 `[type]`。进程退出或客户端关闭时，所有挂起请求被拒绝。

## Further Exploration

- [`@new-harness/tools`](../../core/tools/README.md)——命名空间工具在这里声明。
- [`@new-harness/base`](../../bundle/base/README.md)——从 `<home>/mcp.json` 自动挂载 MCP。

## Model Experience

### What the model sees

`<server>__<tool>` 形式的远程工具，带服务器的说明与 input schema。结果是服务器返回的文本内容。

### Token effect

每个已连接服务器的工具 schema 都会进入每次请求。

### KV Cache effect

增删服务器会改变工具列表与前缀。

## Known Limitations and Deferred Work

- **只有 tools 与 resources。** 每个服务器的 resources 会变成两个额外工具（`<name>__list_resources`、`<name>__read_resource`）；prompts、sampling 与初始化之外的通知没有实现。
- **不重连。** 服务器崩溃后它的工具会一直失败，直到重启 harness。
- **只支持按行分帧。** 不实现 Content-Length 分帧；依赖它的服务器无法工作。
- **没有按服务器的超时或并发限制。** 只有一个全局 30 秒请求超时。
- **配置是本地 JSON。** 没有发现、环境变量插值或安装器。
- **不校验 schema。** 服务器的 `inputSchema` 原样作为工具 schema。

## Dev Note

客户端刻意做小：够信任一个本地 MCP 服务器提供工具，但不足以变成 MCP 平台。配置保持为用户可读可改的文件。
