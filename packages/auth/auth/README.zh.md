---
description: "可选 Bearer token 鉴权：createTokenAuth、tokenFromUrl、env 回退与常量时间比较。"
kind: "package-reference"
---

# @new-harness/auth

[English](README.md) | 中文

## Summary

`@new-harness/auth` 构造可选的 Bearer token 校验器。`createTokenAuth({ token?, env? })` 读显式 token 或 `HARNESS_WEB_TOKEN`；都没设置时返回 `undefined`，宿主保持开放。`tokenFromUrl(url)` 提取 `?token=`，用于页面首次加载。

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
import { createTokenAuth, tokenFromUrl } from '@new-harness/auth'

const auth = createTokenAuth() // HARNESS_WEB_TOKEN
if (auth !== undefined && !auth.check(request.headers.authorization)) {
  // 401
}
```

Web host 用 `--token` 或 `HARNESS_WEB_TOKEN` 启用。

## Understand the implementation

`createTokenAuth` trim 配置的 token，空值返回 `undefined`，宿主据此表示“关闭鉴权”。`check` 要求 `Bearer` scheme（大小写不敏感），先比字节长度，再用 `crypto.timingSafeEqual`。格式不对、没有 `Bearer`、长度不同都失败。`tokenFromUrl` 以假 origin 解析查询，缺失或空值返回 `undefined`。

## Further Exploration

- [`apps/web`](../../../apps/web/README.md)——受保护的页面与 API。
- [`@new-harness/settings`](../../settings/settings/README.md)——设置刻意不存密钥。

## Model Experience

### What the model sees

不看到；鉴权发生在 agent 之前。

### Token effect

无。

### KV Cache effect

无。

## Known Limitations and Deferred Work

- **单一共享 token。** 没有用户、角色、会话或轮换。
- **URL 里的 token 可见。** `?token=` 可能通过历史、日志或 referrer 泄漏。
- **不限流。** 这里不拖慢暴力尝试。
- **没有 TLS。** 默认只绑 loopback；对外暴露需要反向代理。
- **没有 cookie 流程。** 浏览器页面只在内存里保存 token 供 fetch 使用。

## Dev Note

鉴权是一次检查，不是用户系统：够阻止本地端口对局域网敞开，但不是身份层。哪些路由调用它由宿主决定。
