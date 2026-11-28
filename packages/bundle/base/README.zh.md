---
description: "基础组装：从描述符与 `<home>/llm.json` 挂载 LLM provider，再装 record、context、tools、agent、loop、JSONL 持久化与文件工具，并创建一个可对话的 agent。"
kind: "package-reference"
---

# @new-harness/base

[English](README.md) | 中文

## Summary

`@new-harness/base` 是所有入口共享的组装。`createHarness(options)` 挂载 `RecordStore`、`LlmRegistry`、`ContextRegistry`、`ToolRegistry`、`AgentRegistry` 与 `AgentLoop`；按描述符挂载 DeepSeek、Anthropic 与 OpenAI 兼容三个 provider，并在其上应用 `<home>/llm.json`（注入工厂时三个内置 provider 都不挂）；打开或创建 JSONL 会话；注册 system prompt section（有预设时用预设，以及最近一层 `AGENTS.md` 链）；挂载 `read_file`/`write_file`/`list_dir`、`find_files`/`search_text`、`git_status`/`git_diff`/`git_log`、`todo_write`/`todo_read`、`skill_list`/`skill_load`、来自 `<home>/mcp.json` 的 MCP 工具、提供 `ask` 时挂载 `ask_user`、按审批钩子挂载 `run_command`，以及 `fetch_url`（提供后端时再加 `web_search`）；再创建一个绑定到该 record 与模型路由的 agent。返回 context、agent handle、record、session id、home、provider 配置诊断 `llmWarnings` 与 `dispose()`。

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
import { createHarness } from '@new-harness/base'

const harness = await createHarness({ resume: true })
harness.agent.send({ content: 'hello' })
await harness.agent.whenIdle()
console.log(harness.record.deriveMessages().at(-1))
console.log(harness.llmWarnings) // <home>/llm.json 缺失或完全合法时为 []

await harness.dispose()
```

选项：

- `cwd`——文件工具的工作目录，默认 `process.cwd()`；
- `home`——harness home，默认 `HARNESS_HOME` 或 `<cwd>/.harness`；provider 配置从这里读 `<home>/llm.json`；
- `route`——`{ provider, model }`，默认 `deepseek/deepseek-chat`；
- `apiKey`——传给 DeepSeek，默认读 `DEEPSEEK_API_KEY`；
- `openaiApiKey`、`openaiBaseUrl`、`anthropicApiKey`——内置 provider 的显式密钥与端点；优先于环境变量和 `llm.json`；
- `retries`——首个流事件前的重试次数，默认 `0`；
- `sessionId`——打开该会话（文件存在则恢复）；
- `resume`——没有 `sessionId` 时恢复最近会话；
- `systemPrompt`——替换默认 system section；
- `title`——可选的会话显示标题，写入会话元数据；
- `instructions`——读取 cwd 及祖先的 `AGENTS.md`，默认 `true`；
- `preset`——`<home>/presets/<name>.md` 的 agent 模式；选择 prompt、可选路由、工具策略、审批规则、只读与最大步数；
- `sandbox`——`true` 用本地策略门，`'windows-low'` 用 Windows 低完整性 shell/job 命令，`false` 关闭；MCP/LSP/插件不受限；
- `environment`——注入时间/时区/目录/平台，默认 `true`；
- `skills`——加载 `<home>/skills`，默认 `true`；
- `mcp`——启动 `<home>/mcp.json` 的服务器，默认 `true`；
- `guard`——安装在注册表上的 `ToolGuard`（只读模式、allow/deny）；
- `maxHistoryChars`——历史压缩预算，默认 `24_000`；
- `compaction`——`basic`（默认）或 `summary`（一次模型调用摘要旧前缀）；
- `telemetry`——把本地遥测写进 `<home>/telemetry.jsonl`，默认 `false`；
- `search`——可选的 web 搜索后端；没有时不注册 `web_search`；
- `ask`——可选的人类提问实现；没有时不注册 `ask_user`；
- `approve`——审批回调；base 把它注册为 `ctx.approval` provider，供 shell 与 jobs 消费；
- `llmFactory`——整体替换 provider 工厂：只注册 `route.provider`，不挂任何内置 provider；`llm.json` 里 id 匹配的配置照样 apply（测试或其它后端）。

### 用 `llm.json` 配置 provider

base 按描述符挂载 `deepseek`、`anthropic` 与通用 OpenAI 兼容 provider，再应用 `<home>/llm.json`。文件缺失表示没有覆盖；文件坏掉或部分非法时 `createHarness` 不会失败，所有诊断都放在 `harness.llmWarnings` 里，以文件名开头并带字段路径。

```text
{
  "schemaVersion": 1,
  "providers": {
    "deepseek": {
      "models": [
        {
          "id": "deepseek-chat",
          "label": "DeepSeek Chat",
          "contextWindow": 65536,
          "maxOutputTokens": 8192
        }
      ]
    },
    "openai": {
      "baseURL": "http://127.0.0.1:11434/v1",
      "apiKeyEnv": "LOCAL_LLM_KEY",
      "models": [
        {
          "id": "llama3.2",
          "label": "Llama 3.2 (local)",
          "reasoningEfforts": [{ "id": "low" }, { "id": "high", "label": "High" }],
          "inputModalities": ["text", "image"],
          "systemPromptUpdate": "in-history"
        }
      ]
    }
  }
}
```

模型条目按 id 合并进描述符目录：同 id 替换该条，新 id 追加在后。诊断形如 `llm.json: providers.openai.models[0].id must be a non-empty string`（非法模型条目被丢弃）、`llm.json: unknown provider "local-proxy"`（该 id 没有挂载）或 `llm.json: invalid JSON: ...`（整份文件忽略）。非法的 `baseURL` 或 `apiKeyEnv` 按字段丢弃；配置校验失败的 provider 会保持 `configured: false`，其它 provider 照常工作。

## Understand the implementation

挂载顺序就是依赖顺序：record → llm → context → tools → agents → loop。provider 装配有自己的固定顺序：挂载三个描述符 → 读 `<home>/llm.json` → 对文件里出现的每个 provider 调 `configure()`。挂载只建立静态目录；baseURL、密钥环境变量名与模型元数据覆盖都在 `configure()` 时生效。持久化在 `records` 之后、agent 之前构造，所以历史在 `agents.create()` 之前已经恢复。agent 的 driver 负载是 `{ record, route }`，也就是 loop 的 `LoopBinding`。`dispose()` 依次卸载工具、销毁 agent、flush 持久化、销毁 context。

配置面刻意没有硬失败路径。`loadProviderConfig()` 返回 `{ providers, warnings }`：文件缺失是 `({}, [])`，语法错误或顶层不是对象是 `({}, [一条 warning])`，结构合法但个别字段写错时保留能用的部分并逐路径告警。随后 `registerProviders()` 对每个条目调 `ctx.llm.configure()`；未知 id 记一条 warning，配置被拒绝也只记 warning、不抛错。任何情况下坏的 `llm.json` 都不会阻止 agent 被创建。

## Further Exploration

- [`@new-harness/llm`](../../core/llm/README.md)——base 依赖的 provider 注册表、目录合并与 `configure()` 校验。
- [`@new-harness/llm-deepseek`](../../llm/deepseek/README.md)——DeepSeek 描述符与按配置构造器。
- [`@new-harness/llm-openai`](../../llm/openai/README.md)——OpenAI 兼容描述符与按配置构造器。
- [`@new-harness/llm-anthropic`](../../llm/anthropic/README.md)——Anthropic 描述符与按配置构造器。
- [`@new-harness/loop`](../../agent/loop/README.md)——跑轮次的 driver。
- [`@new-harness/session-persistence-jsonl`](../../session/persistence-jsonl/README.md)——会话文件。
- [`@new-harness/tool-fs`](../../fs/tool-fs/README.md)——挂载的文件工具。
- [`@new-harness/tool-shell`](../../shell/tool-shell/README.md)——挂载的 shell 工具。
- [`@new-harness/tool-web`](../../web/tool-web/README.md)——fetch 与可选 search 工具。
- [`@new-harness/tool-search`](../../fs/tool-search/README.md)——文件发现与文本检索。
- [`@new-harness/tool-git`](../../git/tool-git/README.md)——只读 git 工具。
- [`@new-harness/tool-ask-user`](../../interaction/tool-ask-user/README.md)——向人提问。
- [`@new-harness/agent-instructions`](../../context/agent-instructions/README.md)——AGENTS.md 读取。
- [`@new-harness/tool-todo`](../../todo/tool-todo/README.md)——内存待办清单。
- [`@new-harness/skill`](../../skill/skill/README.md)——技能发现与加载。
- [`@new-harness/preset`](../../preset/preset/README.md)——系统提示词预设。
- [`@new-harness/mcp`](../../mcp/mcp/README.md)——MCP stdio 客户端。
- [`@new-harness/tool-policy`](../../policy/tools/README.md)——工具守卫与只读预设。
- [`@new-harness/compaction-summary`](../../compaction/summary/README.md)——基于模型的历史压缩。
- [`@new-harness/telemetry`](../../telemetry/telemetry/README.md)——可选的本地事件日志。

## Model Experience

### What the model sees

一段 system section、恢复出的历史、三个文件工具、`find_files`/`search_text`、`run_command` 与 `fetch_url`。provider 配置不会进入 prompt：它只选端点、密钥变量与目录元数据，都在请求之外。其它都是组装。

### Token effect

每一步都会发送 system section 与会话历史；文件工具结果作为 tool 消息追加。

### KV Cache effect

稳定的 system section 与前缀允许 provider 复用前缀；新的工具结果追加在末尾。

## Known Limitations and Deferred Work

- **一个 harness 一个 agent。** 没有 subagent、团队或同 context 多会话。
- **没有压缩。** 历史会一直增长到 provider 上限。
- **沙箱只是策略门或写隔离。** `sandbox-local` 是命令黑名单；`windows-low` 限制写，但不限制读或网络。文件工具检查工作目录边界；shell 执行审批钩子允许的任何命令。
- **内置 provider 集合是固定的。** DeepSeek、Anthropic 与一个 OpenAI 兼容 provider；其它厂商需要 `llmFactory` 或新适配器。`llm.json` 只能配置已经挂载的 id。
- **目录不是白名单。** `llm.json` 与描述符只提供元数据；两边都没列出的模型 id 仍会原样发给 provider，base 不校验模型名或上下文上限。
- **provider 配置坏掉是 provider 级的。** 文件只在 `createHarness()` 时读一次，没有热加载。校验失败的配置只把该 provider 标成 `configured: false`（调用报 `LLM_PROVIDER_CONFIG`），直到下一次成功的 `configure()`；harness 本身照常启动。
- **没有重试策略。** `retries` 只在首个流事件前重试；没有退避调参、后备 provider 或按错误分类。
- **不向调用方流式输出。** loop 收集完整回复后才返回。

## Dev Note

这是唯一同时认识所有 core 服务的包。把组装放在这里，CLI 才能保持薄壳，将来的 Web host 也能复用同一套挂载。

`tests/base.spec.ts` 覆盖组装行为。`tests/llm-config.spec.ts` 用临时目录与假 descriptor 覆盖配置解析、warning 路径与 apply 语义，不需要密钥也不联网。`npx tsx scripts/llm-providers.ts --json` 会用一份带演示配置的临时 home 打印 provider 目录、合并后的模型与 warning；`--home <dir>` 可直接看真实的 home。
