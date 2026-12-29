---
description: "把 Agent 原始消息转换为可追溯的语义行为片段的官方可安装插件。"
kind: "package-reference"
---

# @new-harness/trajectory-annotation

[English](README.md) | 中文

## Summary

轨迹标注是 Agent 实际行为的读侧表示，而不是最终回答的摘要。插件将 record 中的原始消息切块，由指定模型把连续块归入一套共享的行为标签。每条结果保留原 record 的事件序号、消息字段、精确文本和半开区间；原文不被改写。插件注册一个 record 视图与一个显式调用的工具。

## Table of Contents

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制](#known-limitations)
- [开发备注](#dev-note)

<a id="use-this-package"></a>
## Use this package

沿用已有插件生命周期安装本地工件：

```sh
npm run chat -- plugins install packages/plugin/trajectory-annotation
npm run chat -- plugins list --json
```

安装、运行使用同一个 home/profile。在 hostd API 中，下面的只读视图可同时读取打开及已保存的会话，不调用模型、不花费 token：

```http
GET /api/record-views/trajectory-segments?sessionId=<id>&fromSeq=0&toSeq=25
```

省略 seq 范围即查看全部已提交消息。返回消息字段内的原始切块及索引。seq 范围包含首尾。

需要语义标签时，恢复目标会话，请 Agent 以明确的范围及已配置模型调用 `trajectory_annotate`：

```json
{
  "sessionId": "<已打开的会话 id>",
  "fromSeq": 0,
  "toSeq": 25,
  "provider": "<已配置 provider>",
  "model": "<已配置 model>"
}
```

返回 JSON：会话、seq 区间、请求路由、标签定义、有序来源。每个来源的 `annotations` 包含 `{start, end, label, text}`；区间是原字段内 UTF-16 码元位置，包含 start、不包含 end。每个来源同时携带真实模型尝试报告，包括实际 provider/model 与 provider 报告的用量。

## Understand the implementation

- 读取已提交的 `user/message`、`assistant/message`、`tool/result`。有内容块时读取文本/推理块，不重复读取扁平正文。工具参数关联原工具名与 call ID；结果保留 call ID 和已知错误标记。不读取附件内容。
- 平台句子切分器先将非空来源字段转为带索引的基本块。分类器用一次结构化工具调用，将连续的块归并成语义行为片段。模型只返回索引，不生成原文，原始子串由程序截取。
- 共享词表保持简洁：request（请求）、clarify（澄清）、plan（计划）、inspect（查看）、retrieve（检索）、infer（推断）、act（行动）、observe（观测）、verify（验证）、revise（修正）、report（汇报）、other（其他）。结果带完整定义；标签描述行为功能，不评价好坏。
- 覆盖缺失、区间错误、未知标签、模型输出非法、取消及 provider 失败均显式失败，不填假标签，也无第二条解析路径。record 是唯一事实源，视图和工具不创建第二份日志。

## Further Exploration

| 研究 | 分析单元与表示 | 对本插件的启发 |
|---|---|---|
| [ACT*ONOMY](https://arxiv.org/abs/2605.13625v2)（[代码与数据](https://github.com/gaojie058/iab-actonomy)） | 归纳得出的三层行为分类体系，120 个叶子类别，自动分析轨迹 | 统一词表才能对比不同 Agent；本插件使用独立的小词表，保留消息内原文区间。 |
| [Annotrace](https://arxiv.org/abs/2610.23284) | 将多种轨迹格式规范化为嵌套执行步骤，允许编辑标注规则并由模型辅助 | 执行步骤与标注问题分开；这里直接使用 Harness 的 record 字段和 seq，不引入第二套轨迹格式。 |
| [Canonical Procedural Actions](https://arxiv.org/abs/2609.24264) | 将过程行为关联事件锚点及上下文证据 | 标注必须可回查证据；研究报告的重合度是结构可重复性，并不是语义准确率。 |
| [AgentPProf](https://www.cse.ust.hk/~weiwa/papers/agentprof-agenticos26.pdf) | 带语义名称的嵌套区间，用于资源归因 | 更高层的任务区间与消息局部的行为标签回答不同问题。 |

统一标签序列可以用于分布、转移频率、序列对齐等分析，无需复制原始 record。原文区间完整只能证明可追溯，不能证明标签的语义正确。语义评测应在相同原文区间上比较独立人工标注与模型标注；边界一致率与标签一致率是两个指标。每个来源携带 provider 用量，便于比较标注成本。本插件没有声称小词表的实测准确率。

## Model Experience

每次模型请求带固定词表、一个来源字段的索引切块及 record 元信息。唯一作答工具接收连续块区间和标签，分类器没有执行工具。只有显式调用标注工具才消耗分类模型 token；安装插件或访问切块视图不会发起分类。标注工具自身会增加一份 Agent 工具 schema。

## Known Limitations

标注要求目标 record 已打开/恢复，并使用支持强制工具调用的已配置模型。切块视图也支持已保存会话。每个非空字段独立分类，不推断跨字段关系，且不能在一个句子基本块内部划分边界。过大字段完整发送，超上下文则失败，不默默裁剪。显式调用工具时，选定 provider 会接收指定范围的正文、推理和工具参数/结果。插件不另建标注缓存或持久化，工具结果照常进入 Harness record；附件内容不参与标注。

## Dev Note

插件是常规工件，有 `plugin.json`、ESM 入口、一个受权限检查的工具和对已有 `recordViews` 服务的作用域注册。安装后不依赖工作区包 import。契约测试在独立 home 中安装，通过原生宿主服务运行 record 视图与模型调用，核对原始区间及覆盖失败，并禁用插件验证卸载。
