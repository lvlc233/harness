/**
 * profile 数据层的形状：能力行、清单、解析结果与能力选项，外加行挂载契约。
 *
 * 数据形状之外只有 `applyRows()` 一个行为：把一行行 `mount()` 装进 context，
 * 并把清理函数挂到 context 的 effect 上。行到 `createHarness` 选项的映射在
 * `index.ts`。形状刻意和 `@new-harness/base` 的 `HarnessOptions` 保持字段同名，
 * 入口可以直接展开，不需要再转一层。
 *
 * @module @new-harness/profile/types
 */

import type { Context } from 'cordis'

/** 一行能力开关；`id` 决定它映射到哪个 `createHarness` 选项。 */
export interface ProfileRow {
  /** kebab-case 行 id，例如 `session-tools`。 */
  readonly id: string
  /** 为真时视为该行不存在，解析后不再出现在最终行里。 */
  readonly disabled?: boolean
  /** 行配置；字段随 id 变化，见 README 的行表。整行替换，不做深合并。 */
  readonly config?: Readonly<Record<string, unknown>>
}

/**
 * profile 的入口种类：`dsh <profile>` 按它决定启动哪个宿主。
 *
 * `chat` 是缺省，在终端开一个 REPL；`web` 起 HTTP 宿主；`headless` 跑一轮就
 * 退出；`sdk` 用程序化客户端开 REPL；`acp` 预留给将来的 ACP 入口，这个构建
 * 里没有实现，选它会明确报错而不是静默回落到 chat。
 */
export type ProfileEntry = 'chat' | 'web' | 'headless' | 'sdk' | 'acp'

/** `<home>/profiles/<name>/profile.json` 的内容。 */
export interface ProfileManifest {
  /** 覆盖 profile 名；缺省时用目录名。 */
  readonly name?: string
  /** 入口种类；缺省 `chat`。未知值在解析时报错，错误里列出合法值。 */
  readonly entry?: ProfileEntry
  /** 用户行；按 id 覆盖基线行。 */
  readonly rows?: readonly ProfileRow[]
  /** 要组装的 bundle 包名；按数组顺序叠加，缺省 core → tools → host。 */
  readonly bundles?: readonly string[]
  /** 组装期对 bundle 行的覆盖；按出现顺序生效。 */
  readonly compose?: readonly ComposeOverride[]
}

/** 解析后的 profile：最终行、bundle 名、入口、行覆盖、profile 名与解析期 warning。 */
export interface ResolvedProfile {
  /** profile 名；清单里写了 `name` 时以清单为准。 */
  readonly name: string
  /**
   * 入口种类；清单没写时为 `chat`。
   *
   * 入口包不在本包组装：CLI 读这个字段决定调 chat / web / headless / sdk，
   * 或者对 `acp` 报“本构建没有这个入口”。
   */
  readonly entry: ProfileEntry
  /**
   * profile 自己的目录（`<home>/profiles/<name>`）。
   *
   * 组装期从它解析安装进该目录的 bundle；非默认 profile 的运行时数据根也是它。
   * 目录不存在时照样给出路径，不创建目录。
   */
  readonly dir?: string
  /** 要组装的 bundle 包名；缺省是 `DEFAULT_BUNDLE_NAMES`。 */
  readonly bundles: readonly string[]
  /** 组装期行覆盖；缺省空数组。 */
  readonly compose: readonly ComposeOverride[]
  /**
   * 清单里 `rows[]` 的挂载补丁，由 `loadProfile()` 从用户行派生。
   *
   * 和 {@link compose} 同形、同一条覆盖链：`rows[]` 的 `config` / `disabled`
   * 对已加载 bundle 里的同名行生效，`compose` 排在它后面（同 id 时 `compose`
   * 胜）。`rows[]` 里 `route` / `retries` / `preset` 这类 bundle 没有的 id
   * 只走选项通道，不进这里。缺省或空数组表示用户没写行覆盖。
   *
   * 字段可选：其它包（`eval`）和测试会直接写字面量，缺省按空数组处理。
   */
  readonly rowOverrides?: readonly ComposeOverride[]
  /** 基线行加上用户覆盖后的最终行。 */
  readonly rows: readonly ProfileRow[]
  /** 未知行、重复行等不影响解析的提示。 */
  readonly warnings: readonly string[]
}

/** 模型路由；与 `@new-harness/llm` 的 `ModelRoute` 同形，这里不依赖 llm 包。 */
export interface ProfileRoute {
  /** 已注册的 provider 身份。 */
  readonly provider: string
  /** 该 provider 理解的模型名。 */
  readonly model: string
}

/**
 * route 行可带的生成参数；与 `@new-harness/llm` 的 `LlmCallControls` 同形。
 *
 * 这里不 import llm 包，只保留字段；映射到 `HarnessOptions.generation` 后由
 * loop 交给 `prepareCall()` 合并。显式 CLI flag 覆盖标量字段；`stop` 没有
 * flag，只可能来自这里。
 */
export interface ProfileGeneration {
  /** 推理力度；非空字符串。 */
  readonly reasoningEffort?: string
  /** 输出 token 上限；正整数。 */
  readonly maxTokens?: number
  /** 采样温度；[0,2]。 */
  readonly temperature?: number
  /** 停止序列；非空数组，每个元素非空。 */
  readonly stop?: readonly string[]
}

/**
 * profile 可以配置的 `createHarness` 能力子集。
 *
 * 字段名与 `HarnessOptions` 一致；未出现的键表示“交给 createHarness 的缺省”。
 */
export interface ProfileOptions {
  /** 模型路由；缺省 `deepseek/deepseek-chat`。 */
  readonly route?: ProfileRoute
  /**
   * route 行声明的生成参数；映射到 `HarnessOptions.generation`。
   *
   * 它只包含 profile 显式写的字段；CLI flag 优先于标量字段，provider 默认与
   * 模型元数据默认在 `prepareCall()` 里排在它之后。`stop` 没有 flag 与默认层，
   * 只在这里出现。
   */
  readonly generation?: ProfileGeneration
  /** 预设名；提供时替换默认 system prompt 与模型。 */
  readonly preset?: string
  /** 覆盖默认 system prompt。 */
  readonly systemPrompt?: string
  /** 历史压缩方式；缺省 `basic`。 */
  readonly compaction?: 'basic' | 'summary'
  /** 历史压缩的字符预算；缺省 24_000。 */
  readonly maxHistoryChars?: number
  /** 是否注入时间/目录/平台等环境信息；缺省 true。 */
  readonly environment?: boolean
  /** 是否加载 `<home>/plugins/*.mjs`；缺省 true。 */
  readonly plugins?: boolean
  /** 是否注册 memory 工具；缺省 true。 */
  readonly memory?: boolean
  /** 是否注册 session 搜索工具；缺省 true。 */
  readonly sessionTools?: boolean
  /** sandbox 实现：true/本地策略、windows-low 低完整性、false 关闭。 */
  readonly sandbox?: boolean | 'windows-low'
  /** 本地 sandbox 拒绝的命令子串。 */
  readonly sandboxDeny?: readonly string[]
  /** 是否从 `<home>/lsp.json` 启动语言服务器；缺省 true。 */
  readonly lsp?: boolean
  /** 是否注册目标工具；缺省 true。 */
  readonly goal?: boolean
  /** 是否注册定时提醒工具；缺省 true。 */
  readonly schedule?: boolean
  /** 是否注册 feedback 工具；缺省 true。 */
  readonly feedback?: boolean
  /** 是否启用 subagent 与 delegate 工具；缺省 true。 */
  readonly subagents?: boolean
  /** 是否启用 team/workflow_steps 工具；缺省 true。脚本式 workflow 由 tools bundle 挂载。 */
  readonly team?: boolean
  /** provider 在首个流事件前的重试次数；缺省 0。 */
  readonly retries?: number
}

/** `resolveRows()` 的结果：最终行与被忽略项。 */
export interface RowResolution {
  /** 基线行顺序在前，用户新增的行按出现顺序追加；被 disabled 的行已删除。 */
  readonly rows: readonly ProfileRow[]
  /** 被忽略的用户行。 */
  readonly warnings: readonly string[]
}

/**
 * `dumpConfigSchema()` 需要的一行：id 与可选的 config schema。
 *
 * `RowMount` 结构上满足它，所以调用方可以直接把加载到的行数组传进来。
 */
export interface ConfigSchemaRow {
  /** 行 id。 */
  readonly id: string
  /**
   * 该行 `config` 的 JSON Schema（draft 2020-12，`type: "object"`）。
   *
   * 缺省时该行 config 只约束成 `{ type: "object" }`——不读配置的行不需要
   * 更细的 schema。
   */
  readonly configSchema?: Readonly<Record<string, unknown>>
}

/**
 * 一行可挂载的能力。
 *
 * `mount()` 把自己的服务、工具或监听装进 `ctx`；需要拆掉时返回一个清理函数，
 * 由 {@link applyRows} 注册到 `ctx.effect`，context dispose 时级联执行。
 */
export interface RowMount<T> {
  /** 行 id；同一批行里重复的 id 由后出现的行覆盖。 */
  readonly id: string
  /**
   * 行配置；装配时原样作为第三个参数交给 `mount()`。
   *
   * bundle 自带缺省配置，`compose` 覆盖是整行替换，不做深合并。
   */
  readonly config?: Readonly<Record<string, unknown>>
  /**
   * 该行 `config` 的 JSON Schema（draft 2020-12，`type: "object"`）。
   *
   * 只写该行真正读取的字段；`dumpConfigSchema()` 用它生成 `profile.json` 里
   * `rows[].config` 与 `compose[].config` 的分支。没有 `configSchema` 的行把
   * config 约束成任意对象。
   */
  readonly configSchema?: Readonly<Record<string, unknown>>
  /**
   * 执行挂载。
   * @param ctx - 承载该行的 context；行可以把 effect 都登记在它上面。
   * @param input - 该批行共享的输入，通常是入口解析出的选项与组装状态。
   * @param config - 行配置；来自 `row.config`，没有时 undefined。
   * @returns 可选的清理函数；不需要清理时返回 void。
   */
  mount(
    ctx: Context,
    input: T,
    config?: Readonly<Record<string, unknown>>,
  ): void | (() => void) | Promise<void | (() => void)>
}

/**
 * 一个 bundle 包导出的内容：可挂载的行。
 *
 * `rows` 在组装期挂载；`sessionRows` 要等会话打开、agent 建好之后再挂，所以
 * 单独一批。两个泛型分开，是因为 session 输入比组装输入多出 `opened` 与
 * `agent`，写死成后者会让 bundle-core 反向依赖装配层。
 */
export interface ProfileBundle<T = unknown, S = unknown> {
  /** bundle 身份；缺省用 import 时使用的包名。 */
  readonly id?: string
  /** 组装期行，按依赖顺序排列。 */
  readonly rows: readonly RowMount<T>[]
  /** 开会话、建 agent 之后才挂的行。 */
  readonly sessionRows?: readonly RowMount<S>[]
}

/**
 * 组装期对某一行的覆盖。
 *
 * 三者可组合：`disabled` 删除、`config` 整行替换、`insert` 重排。`insert` 只
 * 改位置，不复制行；锚点缺失时该条覆盖被忽略并记 warning。
 */
export interface ComposeOverride {
  /** 要覆盖的行 id。 */
  readonly id: string
  /** 为真时删除该行。 */
  readonly disabled?: boolean
  /** 整行替换的配置；不深合并。 */
  readonly config?: Readonly<Record<string, unknown>>
  /** 重排目标：把该行挪到锚点行之前或之后。 */
  readonly insert?: {
    /** 锚点行 id；挪到它前面。 */
    readonly before?: string
    /** 锚点行 id；挪到它后面。 */
    readonly after?: string
  }
}

/** `resolveComposeRows()` 的结果：两批最终行与被忽略的覆盖。 */
export interface ComposeResolution<T = unknown, S = unknown> {
  /** 组装期的最终行，按挂载顺序排列。 */
  readonly rows: readonly RowMount<T>[]
  /** 会话打开后的最终行，按挂载顺序排列。 */
  readonly sessionRows: readonly RowMount<S>[]
  /** 未知行 id、缺失锚点等不影响组装的提示。 */
  readonly warnings: readonly string[]
}

/**
 * 按顺序挂载一批行，并把清理函数交给 context 的生命周期。
 *
 * 顺序执行：前一行 `mount()` 完成后才开始下一行，因此行之间的依赖用数组顺序
 * 表达。同一 id 出现多次时只有最后一次声明被挂载（位置沿用第一次出现的位置，
 * 与 `resolveRows()` 的整行替换语义一致）。`mount()` 抛错时错误直接向上传播，
 * 已经挂上的行保持挂载状态，随 context dispose 一起拆掉。
 *
 * @param ctx - 承载所有行的 context。
 * @param rows - 行清单，按依赖顺序排列。
 * @param input - 传给每个 `mount()` 的共享输入。
 * @returns 全部行挂载完成后 fulfilled；行抛错时 rejected。
 */
export async function applyRows<T>(
  ctx: Context,
  rows: readonly RowMount<T>[],
  input: T,
): Promise<void> {
  const effective = new Map<string, RowMount<T>>()
  for (const row of rows) effective.set(row.id, row)
  for (const row of effective.values()) {
    const cleanup = await row.mount(ctx, input, row.config)
    if (typeof cleanup === 'function') ctx.effect(() => cleanup, `row:${row.id}`)
  }
}
