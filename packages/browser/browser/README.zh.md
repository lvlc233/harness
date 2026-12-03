---
description: "浏览器 seam：ctx.browser 的服务定义，打开 http(s) 页面取文本或截图，provider 可替换。"
kind: "package-reference"
---

# @new-harness/browser

[English](README.md) | 中文

## Summary

`@new-harness/browser` 声明 `ctx.browser`：`registerProvider`、`fetchPage`、`screenshot`。本包不启动进程，也不解析 HTML。Provider 决定用本地 headless Edge/Chrome、远程浏览器服务还是测试替身；工具只依赖这组接口。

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
import { BrowserService, BrowserError, parseHttpUrl } from '@new-harness/browser'
import { LocalBrowserProvider } from '@new-harness/browser-local'

await ctx.use(BrowserService)
ctx.browser.registerProvider(new LocalBrowserProvider({}))

const page = await ctx.browser.fetchPage('https://example.com/')
const shot = await ctx.browser.screenshot('https://example.com/', { path: 'example.png' })
```

provider 是普通对象：`{ name, fetchPage, screenshot? }`。宿主注册一个 provider 再挂工具（`@new-harness/tool-browser`），或者直接调用 service（`new-harness browser open`）。

错误是带稳定 `code` 的 `BrowserError`：`BROWSER_INVALID_URL`、`BROWSER_NO_PROVIDER`、`BROWSER_UNSUPPORTED`、`BROWSER_NOT_FOUND`、`BROWSER_TIMEOUT`、`BROWSER_FAILED`。分支看 code，消息给人看。

## Understand the implementation

`BrowserService` 是注册为 `browser` 的 Cordis `Service`，内部是一张 provider 表。`registerProvider` 拒绝空名与重名，返回幂等的 disposer。`fetchPage` 与 `screenshot` 先用 `parseHttpUrl` 校验 URL（只放行 http/https），再按名字或“第一个注册的”选 provider；选中没有 `screenshot` 方法的 provider 时抛 `BROWSER_UNSUPPORTED`，不静默降级。

`BrowserPage.finalUrl` 是“provider 能观察到的最终地址”，不是保证：本地 provider 用 `<base href>` 推断。调用方应把请求的 `url` 当身份，把 `finalUrl` 当提示。

## Further Exploration

- [`@new-harness/browser-local`](../browser-local/README.md) — 本地 headless Edge/Chrome provider。
- [`@new-harness/tool-browser`](../tool-browser/README.md) — consumer（`browser_open` / `browser_screenshot`）。
- [`@new-harness/fs`](../../fs/fs/README.md) — 同样的 seam/provider/tool 结构。

## Model Experience

### What the model sees

不直接看到；它看到的是 `@new-harness/tool-browser` 的 `browser_open` 与 `browser_screenshot`。换 provider 只改变页面怎么打开，不改变工具 schema。

### Token effect

本层没有。页面正文进对话前由工具层截断。

### KV Cache effect

无。

## Known Limitations and Deferred Work

- **只读。** 没有 click、type、scroll、evaluate 或表单提交——接口里就没有，provider 也无法偷偷加上。
- **只有两个操作。** 页面转文本，或一张截图；没有 PDF、DOM 查询、网络抓包。
- **没有能力协商。** provider 要么有 `screenshot`、要么没有，不能查询更细的能力。
- **没有事件。** 没有导航/重定向流，`finalUrl` 只能是尽力而为。

## Dev Note

这个 seam 让工具与 CLI 在没有浏览器的机器上也能测，也让以后换成服务端浏览器 provider 时不用碰工具。接口刻意小：只包含 `browser_open` 与 `browser_screenshot` 需要的字段。
