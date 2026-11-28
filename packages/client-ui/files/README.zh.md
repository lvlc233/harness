---
description: "文件浏览视图：目录树、文件预览与改动列表"
kind: "package-reference"
---

# @new-harness/client-ui-files

[English](README.md) | 中文

## Summary

`@new-harness/client-ui-files` 放 `FilesView`：目录树、文件预览与改动列表。它导出 `lazy()` 包装以保留独立 chunk，以及 `files` 主区域行；工作台 side 设成 `files` 时，同一行也嵌在右侧面板里渲染。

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
import { FilesView, manifest } from '@new-harness/client-ui-files'

// manifest = { id: 'files', slot: 'stage', title: '文件', component: FilesView }
// FilesView 是 lazy 组件，要放在 <Suspense> 里渲染。
// 它接收 { embedded?: boolean }；宿主在右侧面板里传 embedded。
```

## Understand the implementation

包入口就是 lazy 包装，所以原来 `App.tsx` 里 `React.lazy(() => import(...))` 的 chunk 拆分原样保留。宿主把 `id="files"` 这一行渲染两次：一次在主区域，一次在工作台 side 为 `files` 时塞进 `<aside className="inspector">`。禁用这一行两处都没了。

## Further Exploration

- [`apps/client` 行解析](../../../apps/client/src/ui/rows.ts)——默认行如何解析与覆盖。
- [`apps/client` App](../../../apps/client/src/app/App.tsx)——slot 在哪里渲染。
- [`@new-harness/client-ui-core`](../core/README.md)——共享状态与类型。

## Model Experience

### What the model sees

不看到。这个包只渲染浏览器界面，没有文本进入模型上下文。

### Token effect

无。

### KV Cache effect

无。

## Known Limitations and Deferred Work

- 主区域与侧栏是同一行，不能分别覆盖。
- 通过 `@new-harness/client-ui-core/harness-runtime` 读文件，没连上 harness 时进空状态。

## Dev Note

文件从 `apps/client/src/features/files` 原样搬来，改 import 路径，并把 lazy 入口从 `App.tsx` 挪进这个包的 `src/index.ts`。
