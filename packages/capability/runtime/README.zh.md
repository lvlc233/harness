---
description: "加载能力包、查看警告，并排查单写者宿主的启动失败。"
kind: "package-reference"
---

# @new-harness/capability-runtime

[English](README.md) | 中文

## Summary

`hostd` 用这个包加载内置和已安装的能力、调用动作并记录激活与状态变化。客户端通过 `GET /api/capability/state` 查询运行中的宿主。

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations](#known-limitations)
- [Dev Note](#dev-note)

## Use this package

用 `loadBundledCapabilities()` 查看[笔记](capabilities/notes/manifest.json)等内置能力。加载器在源码和发布产物中都按运行时包自身的位置查找 `capabilities/`。

```ts
import { loadBundledCapabilities } from '@new-harness/capability-runtime'

const { capabilities, warnings } = await loadBundledCapabilities()
console.log(capabilities.map(({ manifest }) => manifest.id))
console.log(warnings)
```

根目录下的每个直接子目录都需要 `manifest.json` 和 `server.mjs`。后者导出的 `actions` 对象要为每个声明的动作提供处理函数。可选的 `client.mjs` 与清单、服务端代码共同参与包哈希计算。

- 内置目录缺失时抛出 `CapabilityLoadError`，错误码为 `root-unreadable`，`dir` 指向缺失的目录。用户安装的能力用 `loadCapabilities(root)` 加载，安装目录不存在时两个数组都为空。
- 两种根目录下的非目录条目都会产生 `ignored-entry` 警告，包含绝对路径 `path` 和说明 `message`。
- 任一能力包损坏都会使加载失败。通过 `CapabilityLoadError` 的 `dir`、`code` 和 `message` 定位原因。读取失败分为 `root-unreadable`、`manifest-unreadable`、`server-unreadable` 和 `client-unreadable`。其他失败分为 `manifest-invalid`、`server-import-failed`、`handler-missing` 和 `duplicate-id`。

## Understand the implementation

`createCapabilityRuntime` 合并内置能力与指定根目录加载的能力，两个来源之间的能力 ID 重复也会报错。以运行中宿主的根地址作为 `url`，调用 `await connectCapabilityDaemon({ url }).state()`，快照里的 `catalog` 和 `warnings` 包含两个来源的目录与警告。向 `state` 传入 record ID 时，只过滤会话范围的条目，仍可看到整个宿主的目录与警告。

单个 daemon 持有 `<home>/records/capabilities.lock`，从同目录的 `capabilities.jsonl` 推导状态。恢复只重建状态，不再次执行记录中的动作。关闭时等待 `daemon.close()` 结算试用并释放写权。能力加载失败时，`hostd` 先关闭 daemon，再释放 home 租约。如果清理也失败，抛出的 `AggregateError` 会保留两项失败。

## Further Exploration

- [能力系统设计](../../../docs/能力系统设计.md)说明激活、试用与状态归属。
- [自迭代发布设计](../../../docs/自迭代发布设计.md)说明启动失败对候选的影响。

## Model Experience

[动作服务](../../interaction/action/README.zh.md)列出 `authority` 包含 `model` 的动作。需要确认的动作会在执行前被拒绝。宿主通过状态接口提供加载警告。

## Known Limitations

加载器在宿主进程中导入 `server.mjs`。扫描目录时就会执行模块初始化代码，即使没有调用任何动作也一样。

## Dev Note

[加载测试](tests/runtime.spec.ts)覆盖坏包与警告。[宿主租约测试](../../../apps/hostd/tests/lease.spec.ts)在同一进程中修好坏清单，并用原来的 home 重新启动。
