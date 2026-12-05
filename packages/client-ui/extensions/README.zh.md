---
description: "插件管理视图：真实插件列表、本地目录安装与删除、重载/启停；权限声明只作为声明展示，不当作安全边界"
kind: "package-reference"
---

# @new-harness/client-ui-extensions

[English](README.md) | 中文

## Summary

`@new-harness/client-ui-extensions` 放 `ExtensionsView`：宿主真实的插件行（名称、版本、来源、状态、错误、描述、依赖与可选的工具权限声明），以及从本地目录安装、删除、重载与启停。数据经 `client-ui-core` 运行时来自 `GET /api/plugins`；安装/删除调用 `/api/plugins/install|remove`。失败就地显示，绝不转成成功提示。它导出 lazy 的 `ExtensionsView` 与 `extensions` 主区域行。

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
import { ExtensionsView, manifest } from '@new-harness/client-ui-extensions'

// manifest = { id: 'extensions', slot: 'stage', title: '扩展', component: ExtensionsView }
```

页面上的安装输入框收本地绝对目录。宿主把目录复制到 `<home>/plugins/<manifest.name>` 并启用；清单、依赖或权限错误以非 2xx 返回，页面原样显示。

## Understand the implementation

包把展示与数据分开：`ExtensionsPanel` 通过 props 接收行、加载/错误状态与回调，只保存安装输入与两段式删除确认；`ExtensionsView` 调 `client-ui-core` 运行时（`listPlugins`、`installPlugin`、`removePlugin`、`reloadPlugin`、`setPluginEnabled`）并把每行映射成 `plugin-view.ts` 的 `PluginViewRow`。组件不直接发 HTTP，包里没有演示数据。

刷新失败时保留上一份真实行并在上方显示读取错误。一行展示状态（`loaded` / `failed` / `disabled` / `blocked`）与宿主的错误原文、来源（`package` / `legacy`）、依赖范围，以及宿主报告时的清单声明工具名。legacy 裸文件没有清单，页面直接说明，不渲染空权限列表。只有 `package` 行有删除动作，因为宿主没有“删除裸文件”的操作。

`permissions.tools` 是安装期契约——`apply()` 返回后宿主把声明与实际注册的工具精确比对——不是沙箱。UI 标注为“声明（安装契约，不是安全边界）”，不声称插件只能使用这些工具。宿主没报权限时，行内明确写“后端未提供”，不做猜测。

## Further Exploration

- [`apps/client` 行解析](../../../apps/client/src/ui/rows.ts)——默认行如何解析与覆盖。
- [`apps/client` App](../../../apps/client/src/app/App.tsx)——slot 在哪里渲染。
- [`@new-harness/client-ui-core`](../core/README.md)——共享状态与运行时调用。
- [`@new-harness/plugin`](../../plugin/plugin/README.md)——清单、依赖与权限比对语义。

## Model Experience

### What the model sees

无。本包只渲染浏览器 UI，不把任何文本送进模型上下文。

### Token effect

无。

### KV Cache effect

无。

## Known Limitations and Deferred Work

- **安装只复制本地目录。** 没有 registry、tarball 或版本选择，也不会覆盖已安装包；升级要先删再装。
- **权限是声明，不是边界。** 插件在宿主进程里以完整 context 运行；清单是安装/依赖契约。
- **重载会重建全部插件。** 没有单插件热替换或文件监听。
- **删除不级联。** 依赖方会变成 blocked，需要手动处理；legacy 裸文件只能手工删除。
- **禁用不回滚副作用。** 它只阻止后续重载，不撤销已经生效的副作用。

## Dev Note

原先是 MCP/技能/钩子三个 tab 的演示页；这些 tab 与对应 seed 状态已删除，剩下的是真实插件面。F3 把它拆成 props 驱动的面板 + core 容器，让组件契约可以在不联网的情况下测试，并补上了宿主已有路由却一直没有 UI 的本地安装/删除。
