# Harness 能力

能力是由组合方装配的一项职责。它可以提供操作，也可以约束操作。Run 提供生命周期，Agent Loop 决定如何在模型调用与工具执行之间推进。能力通过调用方接到这些入口。

| 能力 | 作用对象 | 装配位置 |
| --- | --- | --- |
| Plan | 一份有序的计划及其进度 | 上层持有计划实例，按需让 Agent 读取或更新 |
| 权限 | 一次待执行的操作 | 在执行前检查，由调用方提供规则及审批方式 |
| Sandbox | 一次实际执行的命令 | 用隔离执行器运行，命令及参数由调用方提供 |

例如，项目 Harness 可以暴露计划更新工具，将终端工具的请求交给权限能力，再把允许的命令交给 Sandbox。审批可由应用调用 Run 的等待接口，应用负责核对响应对应的操作。计划如何推进由 Agent 或工作流决定。

`capabilities/` 与 `loops/` 平级。能力可依赖通用契约，Run 内核和 Agent Loop 通过组合方接入能力。

## 项目 Agent 如何装配

`createProjectAgent()` 接收调用方提供的模型回调。`createModelProjectAgent()` 使用模型协议适配器装配同一组工具。两者都返回可直接传给 `Run.start()` 的执行函数。

## 工具与模型协议

- 工具定义在 `src/contract/tool.ts` 中表达名称、描述和输入契约。组合方为定义绑定执行器。JSON 参数在实际执行前按原始 schema 校验，文本参数也有独立的输入类型。
- `bindModelTools()` 按目标适配器生成模型声明，并返回不可用工具及原因。只有成功绑定的工具才能进入这次执行的调度表。绑定时名称和身份必须唯一。
- OpenAI Responses、Chat Completions 和 Anthropic Messages 各自处理模型声明、调用与结果。模型的原生续接块保留在模型交互中，例如 Responses 的 reasoning 项与 Anthropic 的原始 assistant 内容块。
- 调用方可以用下方的 HTTP 连接入口，也可以通过 `ToolModel.send` 注入自己的传输。调度保持输入错误和拒绝结果可反馈，执行异常交给 Run，取消后不继续下一轮。

新增模型协议时，实现 `ModelToolCodec` 的声明、用户输入、响应解码、结果编码和请求构造。模型特有的支持条件可由对应目标的 codec 在声明阶段判断。SSE 读取器按协议聚合事件，模型确认整轮完成后才交给同一 codec 和工具调度器。

### 配置供应商和模型

选连接时看服务端点实际提供的协议。模型 ID 则指定该端点上的模型。工具定义可以在这些配置之间复用。

```ts
import { createAnthropicModel, createOpenAIChatModel, createOpenAIModel } from "./src/providers/targets.ts";
import { bindModelTools } from "./src/service/model-tools.ts";

const openai = createOpenAIModel({
  model: openaiModelId,
  apiKey: openaiApiKey,
});

const anthropic = createAnthropicModel({
  model: anthropicModelId,
  apiKey: anthropicApiKey,
  maxTokens: 1024,
});

const chat = createOpenAIChatModel({
  model: chatModelId,
  apiKey: chatApiKey,
  maxCompletionTokens: 1024,
});

const bound = bindModelTools(openai, [add]);
const claude = bindModelTools(anthropic, [add]);
const compatible = bindModelTools(chat, [add]);
```

示例中的模型 ID、凭据和工具 `add` 由应用提供。三种连接都可通过 `endpoint` 指定完整请求地址。远程端点使用 HTTPS，本机回环端点也支持 HTTP。OpenAI Responses 请求加密推理项并在下一轮原样带回。Anthropic Messages 发送 API 版本和输出 token 上限，可按账号类型配置工作区 ID。Chat Completions 通过 `messages` 回传函数工具结果。

三种连接均支持以下选项：

- `stream: true` 请求 SSE。也可以传 `{ onText, onReasoning }` 观察服务端提供的增量。流式参数在收到完成信号后才交给工具。输出上限截断时可从 `PartialModelError` 读取部分文本和已报告的用量。
- `observeUsage` 读取供应商实际报告的 token 用量。 `observeLimits` 读取响应头里的限额和重置时间。是否据此调度，由调用方决定。
- `timeoutMs` 限制每次 HTTP 尝试的时间。 `maxRetries` 配置发送阶段的重试次数，默认 0。只对支持重试的传输失败和状态码重试，并考虑 `Retry-After`。收到成功响应后，流解析失败直接向上传递。
- `beforeRequest` 在每次发送前运行，可由应用接入请求准入。`onRetry` 在重试等待开始前报告下一次尝试、等待时间和原因。`observeGeneration` 报告协议、端点 origin、所请求的模型和服务端实际报告的模型。

完整 JSON 和 SSE 都会在输出上限截断时保留可用的部分文本及用量。截断的调用不会派发。

OpenAI Responses 和 Chat Completions 还支持 `reasoningEffort` 与 `outputSchema: { name, schema }`。选项会转换成各自的请求字段，由选定模型和端点决定是否支持。

### 定义本地工具

```ts
import { tool } from "./src/tools/tool.ts";

const add = tool("add", {
  id: "math.add",
  description: "Add two numbers.",
  input: { a: "number", b: "number" },
  execute: ({ a, b }) => ({ sum: a + b }),
});
```

`tool()` 生成模型声明，并将解析后的值交给 `execute`。简写支持 `"string"`、`"number"` 和 `"boolean"`。每个声明的字段都必填，额外字段会被拒绝。无参数工具用 `input: {}`。

注册时把返回值作为 `ToolBinding` 使用。工具名是模型可见的名字，省略 `id` 时也用它作为标识。需要跨重命名维持身份的工具应显式指定 `id`。

枚举、嵌套结构、默认值和自定义校验可以直接用 Zod schema 作为 `input`。当它无法直接转换时，可以显式提供 `modelSchema` 描述模型提交的原始输入。工具执行仍由 Zod 解析。已经拥有 JSON Schema 的工具可以直接提供 `ToolBinding`。

| 需求 | 旧实现 | 当前整合 |
| --- | --- | --- |
| Agent 能读取、更新计划，后续模型调用能看到结果 | `old/src/kernel/plan.ts` 曾提供 `get_plan` 和 `update_plan` | 每次执行创建自己的 Plan，两个工具复用原有动作，结果通过调用 ID 交回模型 |
| 操作按明确规则放行、拒绝或等待人确认 | 旧循环在工具执行前检查工具策略并等待审批 | 权限守在命令入口，审批使用 `Run.wait`，调用方通过 `Run.respond(id, true/false)` 响应。拒绝作为工具结果返回 |
| 命令能读取项目，同时受所选执行环境约束 | 旧 Docker 终端把项目目录挂载到 `/workspace` | 宿主可配置绝对项目路径，Sandbox 只读挂载到 `/workspace`，命令参数与工作区配置分别来自模型和宿主 |
| 执行完毕或取消后清理容器 | 旧终端管理命令与容器生命周期 | Sandbox 传递取消信号，清理后结束并返回结果或错误 |

计划现在只在当次执行中使用。旧版基于 transcript 的恢复和多写入方版本检查适用于跨执行恢复或共享写入。当前组合只有一个计划实例和串行工具调度。项目写入如需支持，应有单独的授权和挂载范围。

## 迁移时的双向核对

从新实现往回看，核对每项新增能力是否有调用入口，以及旧代码是否已经满足同一需求。从旧实现往前看，逐项核对旧职责是否已由新入口接管。只有行为和调用范围均已接管的旧代码才移除。一个文件同时承担已接管和未接管的职责时，按职责判断。

| 能力 | 新入口 | 旧侧仍承担的职责 |
| --- | --- | --- |
| Plan | 项目 Agent 的 `get_plan`、`update_plan` 调用 Plan 实例 | 旧工具还处理版本、说明和 transcript 恢复，旧 HTTP 查询和恢复上下文也依赖旧计划投影 |
| 权限 | 项目 Agent 的 `run_command` 经过权限检查，审批交给 Run | 旧循环还负责通用工具权限、工具级默认策略和计划模式约束 |
| Sandbox | 项目 Agent 的命令交给 Docker 执行器，项目只读挂载 | 旧终端还负责可写工作区、受保护路径、流式输出和旧容器回收 |

当前三项都已有新调用入口。旧侧已删除计划类型和基本读写、审批等待以及 Docker 命令创建与执行。表中剩余职责留作参考。旧引用允许断开，`old/` 可通过 Git 历史回查完整实现。

## 使用

下面的例子可保存到仓库根目录，使用 `node --import tsx` 运行。它使用本机 Docker 和已经存在的 Linux 镜像 `alpine:3.20`，命令以参数数组传入。

```ts
import { Plan } from './src/capabilities/plan/plan.ts'
import { createPermissions } from './src/capabilities/permissions/permissions.ts'
import { createDockerSandbox } from './src/capabilities/sandbox/sandbox.ts'

const plan = new Plan()
plan.replace([{ step: '读取容器系统信息', status: 'in_progress' }])

const permissions = createPermissions<readonly string[]>({
  decide: args => args.length === 1 && args[0] === 'uname' ? 'allow' : 'deny',
})
const sandbox = createDockerSandbox({ image: 'alpine:3.20' })
const { signal } = new AbortController()
const result = await permissions.run(['uname'], signal, (args, signal) => sandbox.run(args, signal))

if (result.exitCode === 0) {
  plan.replace([{ step: '读取容器系统信息', status: 'completed' }])
}
console.log(plan.read(), result.stdout)
```

- **Plan** 在内存中保存一份计划。调用方决定它归哪个 Run、会话或项目。更新以整份计划为单位。
- **权限** 支持 `allow`、`deny`、`ask`。返回 `ask` 时，由调用方提供 `approve`。只有批准后才调用执行函数。调用方应传入稳定的操作数据，使审批和执行针对同一份参数。
- **Sandbox** 使用 Docker Linux 容器执行，禁用网络。宿主可选配一个可信的绝对目录，只读挂载到 `/workspace`。返回退出码、标准输出和标准错误。使用调用方信任的本地镜像。
