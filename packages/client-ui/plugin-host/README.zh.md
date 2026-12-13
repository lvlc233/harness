---
description: "浏览器侧 UI 插件宿主：解析 /ui-plugins/boot.json，把每个插件模块放进自己的 Cordis fiber 里应用，按行惰性加载并在制品 rev 变化时热替换。"
kind: "package-reference"
---

# @new-harness/client-ui-plugin-host

[English](README.md) | 中文

## Summary

UI 插件协议的浏览器半边。宿主把 `<home>/ui-plugins/*` 合成为启动图（`GET /ui-plugins/boot.json`）；这个包校验启动图、把插件声明的每一行做成惰性 import 的 React 组件、把插件的 `apply(api)` 跑在各自的 Cordis fiber 里，并在宿主推来新 revision 时原地热替换。它不包含任何表现：行挂到哪里（工作台 slot、被召唤的表面、面板）由宿主决定。

合法 slot 是 `stage` / `overlay` / `inspector` / `dock`。`dock` 表示宿主把这一行做成会话条上的常驻入口 chip，点击后召唤对应表面——它是「怎么呈现这一行」的声明，不含能力语义；删掉声明了 dock 的插件，入口随插件一起消失。

## Table of Contents

- [使用这个包](#使用这个包)
- [理解实现](#理解实现)
- [继续探索](#继续探索)
- [模型体验](#模型体验)
- [已知限制](#已知限制)
- [开发注记](#开发注记)

-----

<a id="使用这个包"></a>
## 使用这个包

```ts
import { createPluginRuntime, loadPluginBoot, watchPluginRevision } from '@new-harness/client-ui-plugin-host'

const boot = await loadPluginBoot()
const runtime = createPluginRuntime(boot)
runtime.subscribe(() => {
  for (const row of runtime.rows()) mount(row) // row = { id, slot, component, title?, order? }
})
watchPluginRevision(boot.revision, {
  onChange: async () => {
    const next = await loadPluginBoot()
    await runtime.sync(next)
  },
})
```

`loadPluginBoot()` 在端点缺失或格式坏时返回空图；没有插件是合法状态。`createPluginRuntime()` 只登记惰性组件——插件模块在行首次渲染时才 import，也可以用 `runtime.load(entryId)` 预加载。`runtime.sync(next)` 按插件 id 与 `entry.rev` diff：制品变化先 `await fiber.dispose()` 再重新应用，移除的插件丢掉行、样式与服务。宿主 `release` 变化时调用注入的 `reload()`（缺省整页重载），不做不兼容热切换。

`parsePluginBoot(value)` 是纯校验器，供测试与自定义传输使用：不认识的形状丢条目/行，重复插件 id 保留第一个，warnings 原样保留。

## 理解实现

| 件 | 职责 |
|---|---|
| `parsePluginBoot` | 校验 `release` / `revision` / `entries` / `rows`；不抛错，坏件丢弃 |
| `loadPluginBoot` | `GET /ui-plugins/boot.json`；端点缺失或 JSON 坏 → 空图 |
| `createPluginRuntime` | Cordis 根 Context、每插件 fiber、惰性行组件、按 rev 热替换 |
| `watchPluginRevision` | `GET /ui-plugins/events` SSE；与启动图 revision 不同就回调 |
| `mergePluginRows` | 按 id 把插件行并进宿主默认行（插件胜出），新 id 追加 |
| `renderPluginRow` | 渲染一行；实例或 render 缺失只告警并返回 `null` |

交给 `apply()` 的 `api` 是 `{ React, h, Fragment, modules, ctx, provide, get, effect }`。`provide`/`get`/`effect` 代理到该插件的 Cordis context，卸载 fiber 时级联撤回服务、执行 effect cleanup。`modules` 是固定模块表（`react`、`react-dom`、`react-dom/client`）；插件在 `newHarness.client.external` 里声明了表里没有的模块就不应用。`newHarness.client.styles` 声明的样式由同一个 fiber effect 注入 `<link data-ui-plugin>` 并在卸载时删除。

## 继续探索

- [`@new-harness/client-ui-core`](../core/README.md) — 消费者共用的 store 与 API 运行时。
- `apps/studio/src/runtime/plugin-surfaces.ts` — 把插件行映射成被召唤的表面。
- `apps/web/src/server.ts` — 启动图合成、revision 推送与插件文件服务。

## 模型体验

插件不接触模型。UI 插件提供浏览器行；宿主插件（`<home>/plugins`）提供工具与服务。模式契约不点名插件，两条供给线只在表现层相遇。

## 已知限制

- 插件是本地受信代码：加载模块即执行。协议不含沙箱。
- 行由清单声明；插件不能在运行期新增 `/ui-plugins/boot.json` 之外的行。
- `release`（宿主版本/提交）变化会整页重载，而不是原地替换。
- 固定模块表只暴露 React；插件不能自带 React 副本。

## 开发注记

- `src/index.ts` — 全部运行时：启动图校验、Cordis fiber、惰性行、热替换、revision SSE。
- `tests/ui-plugins.spec.ts` — 契约测试：启动图校验、行合并、fiber 服务/effect 级联、rev 替换、release 兜底。
