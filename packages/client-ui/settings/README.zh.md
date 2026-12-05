---
description: "设置浮层：常规、外观、模型、构成模式、权限、快捷键与数据"
kind: "package-reference"
---

# @new-harness/client-ui-settings

[English](README.md) | 中文

## Summary

`@new-harness/client-ui-settings` 放 `SettingsModal`：常规、外观、模型目录、构成模式、权限、快捷键与数据标签页组成的 portal 弹窗。它导出 lazy 的 `SettingsModal` 与 `settings` 浮层行。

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
import { SettingsModal, manifest } from '@new-harness/client-ui-settings'

// manifest = { id: 'settings', slot: 'overlay', title: '设置', component: SettingsModal }
```

模式页使用导出的 `ModeEditor`（也可从 `@new-harness/client-ui-settings/mode-editor` 取），配 `@new-harness/client-ui-core/mode-editor` 的草稿与分析：

```text
import { ModeEditor } from '@new-harness/client-ui-settings'
import { analyzeModeDraft, parseModeDraft, serializeModeDraft } from '@new-harness/client-ui-core/mode-editor'

const draft = parseModeDraft('my-mode', file.content)
const analysis = analyzeModeDraft(draft)
// <ModeEditor draft={draft} analysis={analysis} onChange={(next) => save(serializeModeDraft(next))} />
```

## Understand the implementation

打开条件仍归宿主（`settingsOpen`），行只决定条件成立时渲染什么。弹窗 portal 到 `document.body`，DOM 位置与行放在哪无关。

模式页维持三份表示一致：可编辑的 `ModeDraft`、发给 `/api/modes/validate` 与 `/api/modes` 的完整文件文本，以及由同一草稿推导的图。解析与序列化在 `@new-harness/client-ui-core/mode-editor`（对 front matter 的纯模块；文件格式就是 preset 格式），增删/排序/kind 切换/routes/tools 的 reducer 也在那里。`ModeEditor` 负责控件与图；`ModesSection` 持有异步生命周期（打开、校验、保存、删除、另存副本），切结构化/源码；文件无法结构化解析时回落到源码视图。保存一定是两步：先 validate，成功才 save；本地分析先拦住明显错误（重复 id、未知目标、回跳、不可达），服务端仍是权威。内置模式只读，只能另存新名字。

图是纯 SVG：节点按数组顺序排布，`next`/顺序边是实线，`routes` 是带决策标签的虚线，未知目标与回跳的边标红；不可达节点用虚线边框。图下方有一段文本摘要（顺序、边数、不可达、坏边数），供读屏使用。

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

- 只做浮层：绕过宿主条件直接渲染会一直开着。
- 设置读写走仓库；还没有服务端设置路由。

## Dev Note

文件从 `apps/client/src/shell/overlays/SettingsModal.tsx` 原样搬来，改 import 路径，lazy 入口现在在 `src/index.ts`。
