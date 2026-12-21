---
description: "在 Studio 中查看当前会话的请求构成、计费和预算。"
kind: "package-reference"
---

# 上下文与用量

[English](README.md) | 中文

## Summary

从 Studio 命令中心打开「上下文与用量」。选一次模型请求，查看哪些内容占了输入空间。展开「按模型计费与会话预算」，查看整段会话的实际用量、费用和预算。切换会话会同时切换 Studio 的当前对话。

## Table of Contents

- [安装与使用](#use-this-package)
- [数据来源](#understand-the-implementation)
- [相关接口](#further-exploration)
- [模型能看到什么](#model-experience)
- [边界](#known-limitations)
- [验证](#dev-note)

## Use this package

在仓库根目录安装依赖并构建 Studio。停止目标实例后，执行下面的命令安装或更新插件，再启动同一份代码构建的 Studio 和宿主。

```sh
node --import tsx packages/plugin/context-audit/install.ts .harness
```

参数是目标配置的数据目录。非默认配置用 `.harness/profiles/<name>`。安装器通过插件平台安装宿主部分，再复制界面文件到该目录的 `ui-plugins/context-audit`。两步独立执行，任一步失败命令都以错误退出。

按 Ctrl+K 或 ⌘K 搜索「上下文与用量」。设置预算要填写总量上限，输入和输出上限可选，单位均为 token。保存或清除会修改当前会话头。切换会话会丢弃未保存的输入。

## Understand the implementation

Studio 提供会话目录和当前选择。插件用同一个会话 ID 读取三项数据。

| 用户的问题 | 来源 |
| --- | --- |
| 这次请求装了什么？ | `context-audit` 视图从当前 record 的请求头与快照推导构成和相邻请求的前缀变化。 |
| 整段会话花了多少？ | `GET /api/usage` 根据模型回执和宿主价格表计费。 |
| 还能用多少？ | `GET /api/session` 读取会话预算和消耗，保存与清除使用 Studio 的预算写入接口。 |

## Further Exploration

参见 [Studio](../../../apps/studio/README.zh.md)、[宿主接口](../../host/api/README.zh.md) 和 [事件日志](../../../docs/事件日志设计.md)。

## Model Experience

工具 `context_audit` 只读当前记录。`view: "summary"` 返回摘要，`view: "step"` 结合 `stepId`（例如 `"3:6"`）返回一步的构成。宿主启用上屏能力时，插件注册 `plugin:context-audit`。模型调用工具不会修改预算。

## Known Limitations

请求构成与前缀复用属于估算。缺少快照时无法比较相邻请求，缺少价格时标明未知或只显示已计价部分。上下文、账单、预算分别显示读取失败的原因。

## Dev Note

运行 `node --import tsx --test packages/plugin/context-audit/tests/*.spec.ts` 检验投影和插件生命周期。页面验收时，在两个计价不同的会话间切换，核对预算只改动所选会话。
