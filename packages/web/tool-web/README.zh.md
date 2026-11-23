---
description: "网络工具：始终注册 fetch_url；提供搜索后端时才注册 web_search。只允许 HTTP(S)，响应有上限，HTML 转纯文本。"
kind: "package-reference"
---

# @new-harness/tool-web

[English](README.md) | 中文

## Summary

`@new-harness/tool-web` 注册 `fetch_url`，并在调用方提供搜索后端时注册 `web_search`。`fetch_url` 只接受 `http`/`https`，跟随重定向，默认响应上限 256 KiB，并把 HTML 转成纯文本。`web_search` 只在提供 `WebSearch` 函数时存在；provider（Tavily、Bing、SearXNG 等）属于宿主。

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

```text
import { Context } from 'cordis'
import ToolRegistry from '@new-harness/tools'
import { mountWebTools, type WebSearch } from '@new-harness/tool-web'

const ctx = new Context()
await ctx.use(ToolRegistry)
mountWebTools(ctx, {
  search: async (query, limit) => searchProvider(query, limit),
})
```

模型看到的工具：

- `fetch_url { url, maxBytes? }`——返回 `HTTP <status> <content-type>` 加文本；
- `web_search { query, limit? }`——仅在提供 `search` 时存在。

## Understand the implementation

`fetch_url` 解析并校验 URL，把工具的取消信号与 30 秒超时合并，按字节上限流式读取，并标记截断。HTML 由 `content-type` 判断；转换会去掉 script/style/注释，把块结束变成换行，去掉标签，并解码常见实体。`web_search` 校验 query，把 `limit` 截到 10，每个结果输出一个块。

## Further Exploration

- [`@new-harness/tools`](../../core/tools/README.md)——声明与执行。
- [`@new-harness/base`](../../bundle/base/README.md)——挂载这些工具并接收 `search` 后端。

## Model Experience

### What the model sees

一个 fetch 工具；配置后还有一个 search 工具。fetch 返回状态与文本；search 返回标题/URL/摘要块。

### Token effect

响应在转换前上限 256 KiB；大页面会被截断。

### KV Cache effect

无。

## Known Limitations and Deferred Work

- **不内置搜索 provider。** 必须由宿主提供；没有时 `web_search` 不存在。
- **没有 SSRF 防护。** 私网地址与 localhost 都允许；审批或沙箱属于别处。
- **HTML 转换很粗。** 没有正文抽取；表格与代码块会丢结构。
- **不执行 JavaScript。** 依赖浏览器的页面只能拿到初始 HTML。
- **没有缓存与 robots 策略。** 每次调用都真实请求。

## Dev Note

搜索 seam 是函数而不是 service：provider 与凭据由宿主决定，本包只负责工具形状。这样网络策略不会进入工具。
