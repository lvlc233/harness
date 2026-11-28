/**
 * profile 数据层的形状：能力行、清单、解析结果与能力选项。
 *
 * 这里只有类型，没有行为；行到 `createHarness` 选项的映射在 `index.ts`。
 * 形状刻意和 `@new-harness/base` 的 `HarnessOptions` 保持字段同名，入口可以
 * 直接展开，不需要再转一层。
 *
 * @module @new-harness/profile/types
 */

/** 一行能力开关；`id` 决定它映射到哪个 `createHarness` 选项。 */
export interface ProfileRow {
  /** kebab-case 行 id，例如 `session-tools`。 */
  readonly id: string
  /** 为真时视为该行不存在，解析后不再出现在最终行里。 */
  readonly disabled?: boolean
  /** 行配置；字段随 id 变化，见 README 的行表。整行替换，不做深合并。 */
  readonly config?: Readonly<Record<string, unknown>>
}

/** `<home>/profiles/<name>/profile.json` 的内容。 */
export interface ProfileManifest {
  /** 覆盖 profile 名；缺省时用目录名。 */
  readonly name?: string
  /** 用户行；按 id 覆盖基线行。 */
  readonly rows?: readonly ProfileRow[]
  /** 第 1 片只接受缺省、空数组或 `['base']`；其它值产生 warning 并被忽略。 */
  readonly bundles?: readonly string[]
}

/** 解析后的 profile：最终行、profile 名与解析期 warning。 */
export interface ResolvedProfile {
  /** profile 名；清单里写了 `name` 时以清单为准。 */
  readonly name: string
  /** 基线行加上用户覆盖后的最终行。 */
  readonly rows: readonly ProfileRow[]
  /** 未知行、重复行、被忽略的 bundles 等不影响解析的提示。 */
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
 * profile 可以配置的 `createHarness` 能力子集。
 *
 * 字段名与 `HarnessOptions` 一致；未出现的键表示“交给 createHarness 的缺省”。
 */
export interface ProfileOptions {
  /** 模型路由；缺省 `deepseek/deepseek-chat`。 */
  readonly route?: ProfileRoute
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
  /** 是否启用 team/workflow 工具；缺省 true。 */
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
