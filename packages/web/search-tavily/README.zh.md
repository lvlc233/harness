---
description: "Tavily 搜索后端：POST /search，把 title/url/content 映射成 harness 的搜索形状，不依赖 SDK。"
kind: "package-reference"
---

# @new-harness/search-tavily

[English](README.md) | 中文

## Summary

`@new-harness/search-tavily` 导出 `createTavilySearch(options)`，返回给 `@new-harness/tool-web` 使用的 `WebSearch` 函数。它用普通 `fetch` 调 Tavily 的 `/search`，把 `{ title, url, content }` 映射成 `{ title, url, snippet }`，默认读 `TAVILY_API_KEY`。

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
import { createTavilySearch } from '@new-harness/search-tavily'

const harness = await createHarness({
  search: createTavilySearch(), // reads TAVILY_API_KEY
})
```

CLI 与 Web host 在 `TAVILY_API_KEY` 存在时自动接上。

## Understand the implementation

工厂只保存选项，不校验 key；第一次调用时读 `options.apiKey ?? process.env.TAVILY_API_KEY`，缺失则报 `TAVILY_API_KEY is not set`。它 POST `{ api_key, query, max_results, search_depth: 'basic' }`，20 秒超时；非 2xx 带上状态码与一小段 body 抛错；其余不截断——tool 已把 `limit` 截到 10。

## Further Exploration

- [`@new-harness/tool-web`](../tool-web/README.md)——消费该函数的 `web_search` 工具。
- [`@new-harness/base`](../../bundle/base/README.md)——它的 `search` 选项。

## Model Experience

### What the model sees

通过 `web_search` 看到标题、URL、摘要块；provider 的选择不可见。

### Token effect

摘要原样返回；`limit` 约束条数。

### KV Cache effect

无。

## Known Limitations and Deferred Work

- **Tavily 专属。** 没有别的搜索厂商；形状是通用的 `WebSearch` seam。
- **key 只来自 env/options。** 没有 OAuth、账户或按会话 key。
- **不重试。** 瞬时失败会直接交给模型。
- **不缓存。** 相同查询会再次请求 API。
- **固定 `search_depth: 'basic'`。** 没有 advanced/news 选项。

## Dev Note

这个包存在，是为了把搜索厂商挡在工具之外：`tool-web` 拥有 schema 与格式化，这个工厂拥有 HTTP 契约，宿主决定 key 是否存在。
