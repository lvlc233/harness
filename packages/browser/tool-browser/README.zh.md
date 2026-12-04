---
description: "面向模型的浏览器工具：browser_open 返回标题与截断正文，browser_screenshot 存一张 PNG。"
kind: "package-reference"
---

# @new-harness/tool-browser

[English](README.md) | 中文

## Summary

`@new-harness/tool-browser` 在 `ctx.browser` 之上声明两个工具：`browser_open`（http(s) URL → 标题加截断后的可见文本）与 `browser_screenshot`（http(s) URL → 保存的 PNG 路径）。本包自己不启动任何进程，真正干活的是 seam 背后的 provider。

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
import { mountBrowserTools } from '@new-harness/tool-browser'

mountBrowserTools(ctx)                 // 用 ctx.browser
mountBrowserTools(ctx, { maxChars: 2000, provider: 'local' })
```

宿主必须先挂 `@new-harness/browser` 与某个 provider（`@new-harness/browser-local`）；只挂工具会抛 `mountBrowserTools requires a browser provider`。

`browser_open` 的输出是确定的：

```text
<标题，或 (no title)>
<finalUrl>

<可见文本，按 maxChars 截断；被截断时末尾有 "[truncated]">
```

页面没有正文时打印 `(no visible text)`。`browser_screenshot` 返回 `screenshot saved to <path> (<width>x<height>)`；provider 不报尺寸时是 `screenshot saved to <path>`。

## Understand the implementation

两个工具都先用 `parseHttpUrl` 校验 URL，再碰 browser service，所以 `file:`、`javascript:` 与随手写的字符串在启动进程之前就以 `unsupported protocol` / `invalid URL` 失败。`browser_open` 向 `ctx.browser.fetchPage` 要一个 `BrowserPage`，把 `text` 按 `maxChars`（默认 4000）截断并补 `[truncated]`，让模型知道页面还有下文。`browser_screenshot` 把可选的 `path` 按工作区根解析（`options.root` → `ctx.fs.root()` → 进程 cwd），root 之外直接以 `"path" escapes the filesystem root` 拒绝、不调用 provider；不传 `path` 时由 provider 在它自己的临时根下写默认文件。结果报告 provider 实际写出的绝对路径。

seam 的错误会变成工具错误结果：provider 没有截图能力是 `browser provider "<name>" does not support screenshots`；找不到浏览器是 `BROWSER_NOT_FOUND` 的消息；超时是 `BROWSER_TIMEOUT` 的消息。它们都不会中断整批调用——tools 层把抛出转成 `isError` 结果。

## Further Exploration

- [`@new-harness/browser`](../browser/README.md) — `ctx.browser` 契约。
- [`@new-harness/browser-local`](../browser-local/README.md) — 默认 provider。
- [`@new-harness/tool-web`](../../web/tool-web/README.md) — `fetch_url`，不需要浏览器时抓纯 HTTP 的选择。

## Model Experience

### What the model sees

`browser_open` 给标题、最终地址与正文，不给 DOM：script、style 与 head 内容已经被去掉，正文有上限。`browser_screenshot` 只给路径——图片不会内联进对话。

### Token effect

每次 `browser_open` 最多花 `maxChars`（默认 4000）字符加两行头部；没有这个上限，一个页面就能吃掉整个上下文。

### KV Cache effect

无。

## Known Limitations and Deferred Work

- **只读。** 不能点击、输入或跟随链接；想深入就再开一个 URL。
- **结果里没有图片。** `browser_screenshot` 只返回路径，模型看不到截了什么。
- **一次调用一个页面。** 调用之间不保持会话，cookie 与登录态不延续。
- **正文只来自 `<body>`。** 标题与元数据只通过两行头部体现。
- **截断只留标记。** 模型知道被截了，但不知道截掉多少。

## Dev Note

工具层是唯一决定“模型能看到多少页面正文”的地方；provider 的上限是内存保护，不是上下文预算。投影留在这里，换 provider 才不会改变模型看到的东西。
