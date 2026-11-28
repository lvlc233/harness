---
description: "SearXNG 搜索后端：GET /search?format=json，映射 title/url/content，读 SEARXNG_URL。"
kind: "package-reference"
---

# @new-harness/search-searxng

[English](README.md) | 中文

## Summary

`@new-harness/search-searxng` 返回给 `@new-harness/tool-web` 使用的 `WebSearch` 函数，后端是 SearXNG 实例的 JSON API。base URL 来自 `SEARXNG_URL` 或选项；结果把 `title`/`url`/`content`（或 `snippet`）映射成 harness 搜索形状，并截到请求的 limit。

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
import { createSearxngSearch } from '@new-harness/search-searxng'

const harness = await createHarness({ search: createSearxngSearch() }) // SEARXNG_URL
```

CLI 与 Web 在设置了 `SEARXNG_URL` 且没有 `TAVILY_API_KEY` 时自动接上。

## Understand the implementation

请求是 `GET <base>/search?q=<encoded>&format=json`，带 accept 头与 20 秒超时。非 2xx 抛错并带状态码与一小段 body。映射优先 `content` 再 `snippet`，缺标题用 `(untitled)`，再按 `limit` 截断。URL 延迟校验，宿主可以先判断是否配置了搜索。

## Further Exploration

- [`@new-harness/tool-web`](../tool-web/README.md)——`web_search` 工具。
- [`@new-harness/search-tavily`](../search-tavily/README.md)——另一个内置后端。

## Model Experience

### What the model sees

通过 `web_search` 看到标题/URL/摘要块；后端不可见。

### Token effect

受工具 limit（最大 10）约束；摘要原样返回。

### KV Cache effect

无。

## Known Limitations and Deferred Work

- **实例必须允许 JSON。** 很多公共实例关闭了该格式。
- **没有鉴权。** 不支持 API key 或 basic auth。
- **没有分类、语言或时间范围。** 只有查询词。
- **不重试、不缓存。**
- **信任实例。** 返回什么就是什么。

## Dev Note

这是 Tavily 的自托管替代：同一个 `WebSearch` seam，不需要厂商 key，但用户得自己运行或信任一个实例。
