---
description: "本地 headless Edge/Chrome provider：--dump-dom 取文本、--screenshot 存 PNG，不新增 npm 依赖。"
kind: "package-reference"
---

# @new-harness/browser-local

[English](README.md) | 中文

## Summary

`@new-harness/browser-local` 用机器上已装的 Edge/Chrome 实现 `BrowserProvider`：取文本走 `<exe> --headless=new --dump-dom`，截图走 `--screenshot`，每次用一个一次性的 `--user-data-dir`，超时强制 kill。不新增 npm 依赖——浏览器本身就是依赖。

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
import { BrowserService } from '@new-harness/browser'
import { LocalBrowserProvider, findBrowserExecutable } from '@new-harness/browser-local'

await ctx.use(BrowserService)
ctx.browser.registerProvider(new LocalBrowserProvider({
  // 可选：executablePath、env、platform、timeoutMs、waitMs、width、height
}))

const page = await ctx.browser.fetchPage('https://example.com/')
```

CLI：`new-harness browser open <url>`、`new-harness browser shot <url> [--out <file>]`。

可执行文件解析顺序：`executablePath` 选项 → `BROWSER_PATH` 环境变量 → 当前平台的常见安装路径（Windows 的 `msedge.exe` / `chrome.exe`、macOS 的 `/Applications/...`、Linux 的 `/usr/bin/...`）。显式配置的路径原样使用：不存在时抛 `BROWSER_NOT_FOUND` 并点名那个路径，不会悄悄换成别的浏览器。常见安装路径按存在性筛选；一个都不存在时的错误信息会给出三条修正办法。CLI 把它写到 stderr 并以退出码 1 结束，不会去等一个不存在的浏览器。

测试注入 `run(executable, args, options)`，不需要机器上有浏览器：

```text
new LocalBrowserProvider({
  run: async (exe, args, options) => ({ code: 0, signal: null, stdout: '<html>…</html>', stderr: '', timedOut: false }),
})
```

## Understand the implementation

`fetchPage` 先校验 http/https、解析可执行文件、建一个临时 `--user-data-dir`，然后运行：

```text
<exe> --headless=new --disable-gpu --no-first-run --user-data-dir=<temp>
      --virtual-time-budget=<waitMs> --dump-dom <url>
```

`--dump-dom` 打印的是渲染后的 DOM，所以抓到的输出里脚本已经跑过。正文只取 `<body>`，去掉 `script`/`style`/`noscript`/`template`/`svg` 与注释，块级结束标签和 `<br>` 变换行，解实体、压空白，最后按 `maxTextChars`（默认 20 万字符）截断。`<title>` 变成 `title`。`--dump-dom` 看不到 HTTP 重定向，所以 `finalUrl` 取 `<base href>` 相对请求 URL 解析的结果；没有 `<base>` 时就是请求 URL。

`screenshot` 用同样的前缀加 `--window-size=<w>x<h>`、`--hide-scrollbars`、`--screenshot=<path>`；PNG 路径是调用方给的 `path`，没给就是临时根目录下的 `new-harness-browser-<ts>-<pid>.png`。报成功前会检查文件确实存在。

超时：runner 在 `timeoutMs`（默认 30 秒，并被 provider 自己的默认值收窄）到点时 kill 子进程，两秒后仍不退出再补 `SIGKILL`；provider 随后抛 `BROWSER_TIMEOUT`。临时 `--user-data-dir` 在每次调用的 `finally` 里删除，成功失败都删。

## Further Exploration

- [`@new-harness/browser`](../browser/README.md) — 服务定义与错误码。
- [`@new-harness/tool-browser`](../tool-browser/README.md) — 消费这个 provider 的工具。
- [`@new-harness/shell-local`](../../shell/shell-local/README.md) — 另一个启动进程的本地 provider。

## Model Experience

### What the model sees

只通过 `browser_open` / `browser_screenshot` 看到：页面标题、最终地址、截断后的可见文本——不是 DOM，不是脚本源码，不是响应头。

### Token effect

有界：正文在 provider 上限截一次，进对话前工具再按 4000 字符（默认）截一次。

### KV Cache effect

无。

## Known Limitations and Deferred Work

- **只读。** 没有 click、type、scroll、表单提交；provider 只打开 URL。
- **依赖本机浏览器。** 必须装 Edge 或 Chrome，没有内置引擎。
- **等待策略是 virtual time。** `--virtual-time-budget` 快进定时器，依赖真实网络延迟、长轮询或动画的页面可能抓早或抓晚。
- **没有 cookie、登录与反爬处理。** 每次调用都是空 profile，验证码与 bot 检查会失败。
- **截图分辨率固定。** 由 `width`/`height`（默认 1280×800）加 `--hide-scrollbars` 决定，没有整页或 device-scale 选项。
- **`finalUrl` 是推断的。** `--dump-dom` 看不到重定向链，只能用 `<base href>`。
- **kill 与清理是尽力而为。** Windows 上杀掉直接子进程不保证所有渲染进程立刻退出，被句柄锁住的临时目录留给系统清理。
- **一次调用一个进程。** 调用之间不复用浏览器会话。
- **不能执行 JavaScript。** 没有在页面里跑表达式的能力。

## Dev Note

provider 刻意做成已装浏览器外面的一层薄壳：真正要小心的是参数拼装、输出收窄和清理。注入的 runner 是让测试保持快、离线、不依赖机器上装了哪个浏览器的接缝。
