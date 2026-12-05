/**
 * profile 数据层：把 `createHarness` 的能力开关表达成可覆盖的行，把 profile
 * 声明的 bundle 包加载、拼装成最终行清单，并提供 profile 目录的安装流。
 *
 * 三条线各管一段：`rows` 是能力开关（映射成 `HarnessOptions` 的子集），由
 * `resolveRows()` + `rowsToOptions()` 处理；`bundles` + `compose` 是要真正挂载
 * 的行，由 `loadBundles()` 加载、`resolveComposeRows()` 按 `disabled` / `config`
 * / `insert` 打补丁，交给 `applyRows()` 挂载；`install.ts` 负责在
 * `<home>/profiles/<name>/` 里用 npm 装包、按 `engines.newHarness` 检查兼容性并
 * 把包名写回清单。{@link profileDataHome} 把 base home 映射到 profile 的运行时
 * 数据根：default 仍是 base home，其它 profile 用自己的目录。
 *
 * 本包不组装 harness：它不 import `@new-harness/base`，也不静态 import 任何
 * bundle 包——bundle 名是运行期动态 import 的。行挂载契约（`RowMount` 与
 * `applyRows`）在 `types.ts`，由三个 bundle 包使用。
 *
 * @module @new-harness/profile
 */

import { createHash } from 'node:crypto'
import { readFileSync, statSync, unwatchFile, watch, watchFile } from 'node:fs'
import type { FSWatcher } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Service } from 'cordis'
import type { Context } from 'cordis'
import { checkBundleEngines, locateBundleManifest, resolveHostVersion } from './install.ts'
import { assertProfileName, DEFAULT_BUNDLE_NAMES, DEFAULT_PROFILE_NAME, stripBom } from './shared.ts'
import type {
  ComposeOverride,
  ComposeResolution,
  ConfigSchemaRow,
  ProfileBundle,
  ProfileEntry,
  ProfileOptions,
  ProfileRow,
  ResolvedProfile,
  RowMount,
  RowResolution,
} from './types.ts'

export * from './types.ts'
export * from './shared.ts'
export * from './install.ts'

/**
 * 当前 `createHarness` 缺省值的行集合。
 *
 * 每行只写它有意义的字段；`system-prompt` 行没有 config，因为缺省 prompt 由
 * `createHarness` 自己持有，profile 不复制它，避免两份文案漂移。
 */
export const BASE_ROWS: readonly ProfileRow[] = Object.freeze([
  Object.freeze({ id: 'system-prompt', config: Object.freeze({}) }),
  Object.freeze({ id: 'route', config: Object.freeze({ provider: 'deepseek', model: 'deepseek-chat' }) }),
  Object.freeze({ id: 'compaction', config: Object.freeze({ strategy: 'basic', maxHistoryChars: 24_000 }) }),
  Object.freeze({ id: 'environment', config: Object.freeze({ enabled: true }) }),
  Object.freeze({ id: 'plugins', config: Object.freeze({ enabled: true }) }),
  Object.freeze({ id: 'memory', config: Object.freeze({ enabled: true }) }),
  Object.freeze({ id: 'session-tools', config: Object.freeze({ enabled: true }) }),
  Object.freeze({ id: 'sandbox', config: Object.freeze({ enabled: true, kind: 'local' }) }),
  Object.freeze({ id: 'lsp', config: Object.freeze({ enabled: true }) }),
  Object.freeze({ id: 'goal', config: Object.freeze({ enabled: true }) }),
  Object.freeze({ id: 'schedule', config: Object.freeze({ enabled: true }) }),
  Object.freeze({ id: 'feedback', config: Object.freeze({ enabled: true }) }),
  Object.freeze({ id: 'subagents', config: Object.freeze({ enabled: true }) }),
  Object.freeze({ id: 'team', config: Object.freeze({ enabled: true }) }),
  Object.freeze({ id: 'retries', config: Object.freeze({ retries: 0 }) }),
])

/**
 * 能识别的行 id。
 *
 * 比 `BASE_ROWS` 多一个 `preset`：preset 没有缺省值，所以不在基线里，但用户
 * profile 可以加一行把它固定下来。
 */
export const KNOWN_ROW_IDS: readonly string[] = Object.freeze([
  'system-prompt',
  'route',
  'compaction',
  'environment',
  'plugins',
  'memory',
  'session-tools',
  'sandbox',
  'lsp',
  'goal',
  'schedule',
  'feedback',
  'subagents',
  'team',
  'retries',
  'preset',
])

/**
 * 能识别的 profile 入口，顺序与错误信息的枚举一致。
 *
 * 与 {@link ProfileEntry} 同源；解析清单时用它校验，`dsh <profile>` 的启动器
 * 也按它汇报合法值。`acp` 在这里是合法值：清单可以声明它，但当前构建的启动器
 * 会明确报“不可用”，这样入口切换不需要改 profile 格式。
 */
export const PROFILE_ENTRIES: readonly ProfileEntry[] = Object.freeze([
  'chat',
  'web',
  'headless',
  'sdk',
  'acp',
])

/**
 * 判断值是否为非数组的普通对象。
 * @param value - 待判断的值。
 * @returns 是普通对象时为 true。
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 把任意错误压成一行可读文本。
 * @param error - 捕获到的错误。
 * @returns 错误消息或字符串化结果。
 */
function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 判断读取错误是否表示文件不存在。
 * @param error - 捕获到的错误。
 * @returns `ENOENT` 时为 true。
 */
function isNotFound(error: unknown): boolean {
  return isRecord(error) && error.code === 'ENOENT'
}

/**
 * 把配置值压成可放进错误/警告的短文本。
 * @param value - 配置值。
 * @returns JSON 文本或 `String()` 结果。
 */
function describeValue(value: unknown): string {
  if (value === undefined) return 'undefined'
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

/**
 * 按 code unit 比较字符串；不随 locale 变化。
 * @param left - 左侧字符串。
 * @param right - 右侧字符串。
 * @returns 负数、0 或正数。
 */
function compareText(left: string, right: string): number {
  if (left === right) return 0
  return left < right ? -1 : 1
}

/**
 * 拒绝配置对象里的未知键，让拼写错误当场失败。
 * @param config - 行配置。
 * @param allowed - 该行允许的键。
 * @param where - 报错定位前缀。
 */
function assertKeys(config: Readonly<Record<string, unknown>>, allowed: readonly string[], where: string): void {
  for (const key of Object.keys(config)) {
    if (!allowed.includes(key)) {
      throw new Error(`${where}: unknown config key "${key}"; expected ${allowed.length === 0 ? 'no keys' : allowed.join(', ')}`)
    }
  }
}

/**
 * 读一个可选字符串字段。
 * @param config - 行配置。
 * @param key - 字段名。
 * @param where - 报错定位前缀。
 * @param allowEmpty - 是否接受空字符串；缺省不接受。
 * @returns 字段值；字段不存在时为 undefined。
 */
function readString(
  config: Readonly<Record<string, unknown>>,
  key: string,
  where: string,
  allowEmpty = false,
): string | undefined {
  const value = config[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string') {
    throw new Error(`${where}: config.${key} must be a string, got ${describeValue(value)}`)
  }
  if (!allowEmpty && value === '') {
    throw new Error(`${where}: config.${key} must be a non-empty string`)
  }
  return value
}

/**
 * 读一个可选布尔字段。
 * @param config - 行配置。
 * @param key - 字段名。
 * @param where - 报错定位前缀。
 * @returns 字段值；字段不存在时为 undefined。
 */
function readBoolean(
  config: Readonly<Record<string, unknown>>,
  key: string,
  where: string,
): boolean | undefined {
  const value = config[key]
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') {
    throw new Error(`${where}: config.${key} must be a boolean, got ${describeValue(value)}`)
  }
  return value
}

/**
 * 读布尔开关行唯一的 `enabled` 字段。
 * @param config - 行配置。
 * @param where - 报错定位前缀。
 * @returns 开关值；字段不存在时为 undefined。
 */
function readEnabled(
  config: Readonly<Record<string, unknown>>,
  where: string,
): boolean | undefined {
  assertKeys(config, ['enabled'], where)
  return readBoolean(config, 'enabled', where)
}

/**
 * 读一个可选非负整数字段。
 * @param config - 行配置。
 * @param key - 字段名。
 * @param where - 报错定位前缀。
 * @returns 字段值；字段不存在时为 undefined。
 */
function readInteger(
  config: Readonly<Record<string, unknown>>,
  key: string,
  where: string,
): number | undefined {
  const value = config[key]
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new Error(`${where}: config.${key} must be a non-negative integer, got ${describeValue(value)}`)
  }
  return value
}

/**
 * 读一个可选正整数字段。
 * @param config - 行配置。
 * @param key - 字段名。
 * @param where - 报错定位前缀。
 * @returns 字段值；字段不存在时为 undefined。
 */
function readPositiveInteger(
  config: Readonly<Record<string, unknown>>,
  key: string,
  where: string,
): number | undefined {
  const value = config[key]
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new Error(`${where}: config.${key} must be a positive integer, got ${describeValue(value)}`)
  }
  return value
}

/**
 * 读一个可选采样温度字段。
 * @param config - 行配置。
 * @param key - 字段名。
 * @param where - 报错定位前缀。
 * @returns 字段值；字段不存在时为 undefined。
 */
function readTemperature(
  config: Readonly<Record<string, unknown>>,
  key: string,
  where: string,
): number | undefined {
  const value = config[key]
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 2) {
    throw new Error(`${where}: config.${key} must be a number within [0,2], got ${describeValue(value)}`)
  }
  return value
}

/**
 * 读一个可选的字符串数组字段。
 * @param config - 行配置。
 * @param key - 字段名。
 * @param where - 报错定位前缀。
 * @returns 字段值；字段不存在时为 undefined。
 */
function readStringArray(
  config: Readonly<Record<string, unknown>>,
  key: string,
  where: string,
): readonly string[] | undefined {
  const value = config[key]
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || item === '')) {
    throw new Error(`${where}: config.${key} must be an array of non-empty strings, got ${describeValue(value)}`)
  }
  return Object.freeze([...value] as string[])
}

/**
 * 读 sandbox 行的文件访问级别；只接受三个合法值。
 * @param config - 行配置。
 * @param where - 报错定位前缀。
 * @returns 访问级别；没写时 undefined。
 */
function readSandboxAccess(
  config: Readonly<Record<string, unknown>>,
  where: string,
): 'read-only' | 'workspace-write' | 'danger-full-access' | undefined {
  const value = config.access
  if (value === undefined) return undefined
  if (value !== 'read-only' && value !== 'workspace-write' && value !== 'danger-full-access') {
    throw new Error(`${where}: config.access must be "read-only", "workspace-write" or "danger-full-access", got ${describeValue(value)}`)
  }
  return value
}

/**
 * 从行 config 读 sandbox 的生效文件访问级别。
 *
 * 这是 `sandbox` 行语义的唯一实现：`rows[]` 映射成选项、bundle 的 `sandbox`
 * 行挂 provider、`subprocess` 行选后端都调它。行 config 优先（`enabled: false`
 * 关闭、`kind` 决定本地策略还是 windows-low），没写的字段回落 `fallback`。
 *
 * 参数里刻意不做校验：`rows[]` 在解析期已经校验过；`compose` 的 config 是用户
 * 直接写的，按“能认的字段才认”宽容读取，拼错键由 `--dump-config-schema` 报。
 *
 * @param config - 行配置；缺省或空对象表示没写。
 * @param fallback - 入口选项里的 sandbox 值。
 * @returns 生效访问级别；两边都没指定时为 undefined。
 */
export function sandboxAccessFromConfig(
  config: Readonly<Record<string, unknown>> | undefined,
  fallback: boolean | 'windows-low' | undefined,
): boolean | 'windows-low' | undefined {
  if (config?.enabled === false) return false
  if (config?.kind === 'windows-low') return 'windows-low'
  if (config?.kind === 'local') return true
  if (config?.enabled === true) return true
  return fallback
}

/**
 * 从行 config 读 sandbox 的拒绝命令子串；没写或形状不对时回落入口选项。
 * @param config - 行配置。
 * @param fallback - 入口选项里的 `sandboxDeny`。
 * @returns 拒绝子串；都没指定时为 undefined。
 */
export function sandboxDenyFromConfig(
  config: Readonly<Record<string, unknown>> | undefined,
  fallback: readonly string[] | undefined,
): readonly string[] | undefined {
  const deny = config?.deny
  if (!Array.isArray(deny)) return fallback
  return deny.every((item) => typeof item === 'string') ? (deny as readonly string[]) : fallback
}

/**
 * 把一行映射成选项；未知 id 返回空对象（忽略）。
 * @param row - 一行能力开关。
 * @param where - 报错定位前缀。
 * @returns 该行贡献的选项字段。
 */
function rowOptions(row: ProfileRow, where: string): Partial<ProfileOptions> {
  const config = row.config ?? {}
  switch (row.id) {
    case 'environment': {
      const enabled = readEnabled(config, where)
      return enabled === undefined ? {} : { environment: enabled }
    }
    case 'plugins': {
      const enabled = readEnabled(config, where)
      return enabled === undefined ? {} : { plugins: enabled }
    }
    case 'memory': {
      const enabled = readEnabled(config, where)
      return enabled === undefined ? {} : { memory: enabled }
    }
    case 'session-tools': {
      const enabled = readEnabled(config, where)
      return enabled === undefined ? {} : { sessionTools: enabled }
    }
    case 'lsp': {
      const enabled = readEnabled(config, where)
      return enabled === undefined ? {} : { lsp: enabled }
    }
    case 'goal': {
      const enabled = readEnabled(config, where)
      return enabled === undefined ? {} : { goal: enabled }
    }
    case 'schedule': {
      const enabled = readEnabled(config, where)
      return enabled === undefined ? {} : { schedule: enabled }
    }
    case 'feedback': {
      const enabled = readEnabled(config, where)
      return enabled === undefined ? {} : { feedback: enabled }
    }
    case 'subagents': {
      const enabled = readEnabled(config, where)
      return enabled === undefined ? {} : { subagents: enabled }
    }
    case 'team': {
      const enabled = readEnabled(config, where)
      return enabled === undefined ? {} : { team: enabled }
    }
    case 'system-prompt': {
      assertKeys(config, ['text'], where)
      const text = readString(config, 'text', where)
      return text === undefined ? {} : { systemPrompt: text }
    }
    case 'route': {
      assertKeys(config, ['provider', 'model', 'reasoningEffort', 'maxTokens', 'temperature', 'stop'], where)
      const provider = readString(config, 'provider', where)
      const model = readString(config, 'model', where)
      if (provider === undefined || model === undefined) {
        throw new Error(`${where}: config.provider and config.model are both required`)
      }
      const reasoningEffort = readString(config, 'reasoningEffort', where)
      const maxTokens = readPositiveInteger(config, 'maxTokens', where)
      const temperature = readTemperature(config, 'temperature', where)
      const stop = readStringArray(config, 'stop', where)
      if (
        stop !== undefined
        && (stop.length === 0 || stop.some((entry) => entry.trim() === ''))
      ) {
        throw new Error(`${where}: config.stop must be a non-empty array of non-empty strings`)
      }
      return {
        route: Object.freeze({ provider, model }),
        ...(reasoningEffort === undefined
          && maxTokens === undefined
          && temperature === undefined
          && stop === undefined
          ? {}
          : {
            generation: Object.freeze({
              ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
              ...(maxTokens === undefined ? {} : { maxTokens }),
              ...(temperature === undefined ? {} : { temperature }),
              ...(stop === undefined ? {} : { stop }),
            }),
          }),
      }
    }
    case 'compaction': {
      assertKeys(config, ['strategy', 'maxHistoryChars'], where)
      const strategy = readString(config, 'strategy', where)
      if (strategy !== undefined && strategy !== 'basic' && strategy !== 'summary') {
        throw new Error(`${where}: config.strategy must be "basic" or "summary", got ${describeValue(strategy)}`)
      }
      const maxHistoryChars = readInteger(config, 'maxHistoryChars', where)
      return {
        ...(strategy === undefined ? {} : { compaction: strategy }),
        ...(maxHistoryChars === undefined ? {} : { maxHistoryChars }),
      }
    }
    case 'sandbox': {
      assertKeys(config, ['enabled', 'kind', 'access', 'deny'], where)
      // 先校验形状（错误带文件与行号），语义映射只有 sandboxAccessFromConfig 一份。
      readBoolean(config, 'enabled', where)
      const kind = readString(config, 'kind', where)
      if (kind !== undefined && kind !== 'local' && kind !== 'windows-low' && kind !== 'os') {
        throw new Error(`${where}: config.kind must be "local", "windows-low" or "os", got ${describeValue(kind)}`)
      }
      readSandboxAccess(config, where)
      const deny = readStringArray(config, 'deny', where)
      const sandbox = sandboxAccessFromConfig(config, undefined)
      return {
        ...(sandbox === undefined ? {} : { sandbox }),
        ...(deny === undefined ? {} : { sandboxDeny: deny }),
      }
    }
    case 'retries': {
      assertKeys(config, ['retries'], where)
      const retries = readInteger(config, 'retries', where)
      return retries === undefined ? {} : { retries }
    }
    case 'preset': {
      assertKeys(config, ['name'], where)
      const name = readString(config, 'name', where)
      return name === undefined ? {} : { preset: name }
    }
    default:
      // 未知 id 由 resolveRows 给出 warning；这里不重复报错。
      return {}
  }
}

/**
 * 校验并读取清单里的一行。
 * @param value - `rows` 里的一项。
 * @param where - 报错定位前缀。
 * @returns 校验后的行。
 */
function parseRow(value: unknown, where: string): ProfileRow {
  if (!isRecord(value)) throw new Error(`${where} must be an object`)
  assertKeys(value, ['id', 'disabled', 'config'], where)
  const id = value.id
  if (typeof id !== 'string' || id === '') {
    throw new Error(`${where}.id must be a non-empty string`)
  }
  if (value.disabled !== undefined && typeof value.disabled !== 'boolean') {
    throw new Error(`${where}.disabled must be a boolean, got ${describeValue(value.disabled)}`)
  }
  if (value.config !== undefined && !isRecord(value.config)) {
    throw new Error(`${where}.config must be an object, got ${describeValue(value.config)}`)
  }
  return Object.freeze({
    id,
    ...(value.disabled === undefined ? {} : { disabled: value.disabled }),
    ...(value.config === undefined ? {} : { config: Object.freeze({ ...value.config }) }),
  })
}

/**
 * 校验并读取 `compose` 里的一条覆盖。
 * @param value - `compose` 里的一项。
 * @param where - 报错定位前缀。
 * @returns 校验后的覆盖。
 */
function parseComposeOverride(value: unknown, where: string): ComposeOverride {
  if (!isRecord(value)) throw new Error(`${where} must be an object`)
  assertKeys(value, ['id', 'disabled', 'config', 'insert'], where)
  const id = value.id
  if (typeof id !== 'string' || id === '') {
    throw new Error(`${where}.id must be a non-empty string`)
  }
  if (value.disabled !== undefined && typeof value.disabled !== 'boolean') {
    throw new Error(`${where}.disabled must be a boolean, got ${describeValue(value.disabled)}`)
  }
  if (value.config !== undefined && !isRecord(value.config)) {
    throw new Error(`${where}.config must be an object, got ${describeValue(value.config)}`)
  }
  let insert: { before?: string; after?: string } | undefined
  if (value.insert !== undefined) {
    if (!isRecord(value.insert)) {
      throw new Error(`${where}.insert must be an object, got ${describeValue(value.insert)}`)
    }
    assertKeys(value.insert, ['before', 'after'], `${where}.insert`)
    const before = readString(value.insert, 'before', `${where}.insert`)
    const after = readString(value.insert, 'after', `${where}.insert`)
    if (before !== undefined && after !== undefined) {
      throw new Error(`${where}.insert must have one of "before"/"after", not both`)
    }
    if (before === undefined && after === undefined) {
      throw new Error(`${where}.insert must have "before" or "after"`)
    }
    insert = Object.freeze({
      ...(before === undefined ? {} : { before }),
      ...(after === undefined ? {} : { after }),
    })
  }
  return Object.freeze({
    id,
    ...(value.disabled === undefined ? {} : { disabled: value.disabled }),
    ...(value.config === undefined ? {} : { config: Object.freeze({ ...value.config }) }),
    ...(insert === undefined ? {} : { insert }),
  })
}

/**
 * 校验 bundle 导出的一批行。
 *
 * 行只需要两件事：非空字符串 `id` 和函数 `mount`。多出来的字段不管，bundle 包
 * 自己负责实现细节；缺 `mount` 说明导出写错了，当场抛错并带上 bundle 名。
 *
 * @param value - 导出的行数组。
 * @param where - 报错定位前缀。
 * @returns 校验后的行数组。
 */
function parseBundleRows<T>(value: unknown, where: string): readonly RowMount<T>[] {
  if (!Array.isArray(value)) {
    throw new Error(`${where} must be an array of row mounts, got ${describeValue(value)}`)
  }
  const rows = value as readonly RowMount<T>[]
  for (const [index, row] of rows.entries()) {
    if (!isRecord(row)) throw new Error(`${where}[${index}] must be an object`)
    if (typeof row.id !== 'string' || row.id === '') {
      throw new Error(`${where}[${index}].id must be a non-empty string`)
    }
    if (typeof row.mount !== 'function') {
      throw new Error(`${where}[${index}] ("${row.id}").mount must be a function`)
    }
    if (row.config !== undefined && !isRecord(row.config)) {
      throw new Error(`${where}[${index}] ("${row.id}").config must be an object`)
    }
    if (row.configSchema !== undefined && !isRecord(row.configSchema)) {
      throw new Error(`${where}[${index}] ("${row.id}").configSchema must be an object`)
    }
  }
  return rows
}

/**
 * 把一个 bundle 模块的导出读成 {@link ProfileBundle}。
 *
 * 优先取 `profileBundle`；没有时按 `{ rows, sessionRows }` 读顶层导出，兼容
 * 直接导出两批行的包。
 *
 * @param module - 动态 import 的结果。
 * @param name - 用来定位错误的 bundle 名。
 * @returns 校验后的 bundle。
 */
function parseBundle<T, S>(module: unknown, name: string): ProfileBundle<T, S> {
  const where = `bundle "${name}"`
  if (!isRecord(module)) throw new Error(`${where} did not export a module object`)
  const declared: unknown = module.profileBundle
    ?? (module.rows === undefined && module.sessionRows === undefined
      ? undefined
      : { rows: module.rows, sessionRows: module.sessionRows })
  if (declared === undefined) {
    throw new Error(`${where} did not export profileBundle or rows`)
  }
  if (!isRecord(declared)) throw new Error(`${where}: profileBundle must be an object`)
  if (declared.id !== undefined && (typeof declared.id !== 'string' || declared.id === '')) {
    throw new Error(`${where}: profileBundle.id must be a non-empty string`)
  }
  const rows = parseBundleRows<T>(declared.rows, `${where}: profileBundle.rows`)
  const sessionRows = declared.sessionRows === undefined
    ? undefined
    : parseBundleRows<S>(declared.sessionRows, `${where}: profileBundle.sessionRows`)
  return Object.freeze({
    id: typeof declared.id === 'string' ? declared.id : name,
    rows,
    ...(sessionRows === undefined ? {} : { sessionRows }),
  })
}


/**
 * 读取 `<home>/profiles/<name>/profile.json` 并与基线行合并。
 *
 * `default` 且文件不存在时返回基线行与默认 bundle 名；非 default 缺失时报错。
 * 清单形状、行配置、`entry` 或 compose 覆盖非法时直接抛错，错误信息带文件路径
 * 与位置。
 *
 * `bundles` 只校验形状（非空字符串数组）；包是否存在、导出对不对，要等
 * {@link loadBundles} 真正 import 时才知道。`[]` 与缺省等价，都取
 * {@link DEFAULT_BUNDLE_NAMES}。`entry` 缺省 `chat`，只接受
 * {@link PROFILE_ENTRIES} 里的值。
 *
 * @param home - harness home。
 * @param name - profile 名；缺省 `default`。
 * @returns 最终行、bundle 名、入口、compose 覆盖、profile 名、profile 目录与 warning。
 */
export async function loadProfile(home: string, name: string = DEFAULT_PROFILE_NAME): Promise<ResolvedProfile> {
  assertProfileName(name)
  const file = join(home, 'profiles', name, 'profile.json')
  let text: string | undefined
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if (!isNotFound(error)) throw new Error(`cannot read profile ${file}: ${describeError(error)}`)
  }
  if (text === undefined) {
    if (name === DEFAULT_PROFILE_NAME) {
      return {
        name,
        entry: 'chat',
        dir: join(home, 'profiles', name),
        bundles: DEFAULT_BUNDLE_NAMES,
        compose: Object.freeze([]),
        rowOverrides: Object.freeze([]),
        rows: BASE_ROWS,
        warnings: Object.freeze([]),
      }
    }
    throw new Error(`profile "${name}" not found: ${file}`)
  }
  let value: unknown
  try {
    value = JSON.parse(stripBom(text))
  } catch (error) {
    throw new Error(`profile ${file} is not valid JSON: ${describeError(error)}`)
  }
  if (!isRecord(value)) throw new Error(`profile ${file} must be a JSON object`)
  assertKeys(value, ['name', 'entry', 'rows', 'bundles', 'compose'], `profile ${file}`)

  const overrideName = value.name
  if (overrideName !== undefined && (typeof overrideName !== 'string' || overrideName === '')) {
    throw new Error(`profile ${file}: name must be a non-empty string, got ${describeValue(overrideName)}`)
  }

  const warnings: string[] = []
  const entry = parseEntry(value.entry, `profile ${file}`)
  const bundles = parseBundles(value.bundles, `profile ${file}`)
  const compose = parseCompose(value.compose, `profile ${file}`)

  const rawRows = value.rows
  if (rawRows !== undefined && !Array.isArray(rawRows)) {
    throw new Error(`profile ${file}: rows must be an array, got ${describeValue(rawRows)}`)
  }
  const userRows: ProfileRow[] = []
  const seen = new Set<string>()
  for (const [index, item] of (rawRows ?? []).entries()) {
    const row = parseRow(item, `profile ${file}: rows[${index}]`)
    if (KNOWN_ROW_IDS.includes(row.id)) {
      // 提前校验配置，让报错指向文件与行号，而不是等到映射阶段。
      rowOptions(row, `profile ${file}: rows[${index}] (id "${row.id}")`)
    }
    if (seen.has(row.id)) {
      warnings.push(`profile ${file}: duplicate row "${row.id}" at rows[${index}]; the last declaration wins`)
    } else {
      seen.add(row.id)
    }
    userRows.push(row)
  }

  const resolved = resolveRows(BASE_ROWS, userRows)
  warnings.push(...resolved.warnings)
  // `rows[]` 是能力开关，但它写的 config / disabled 对 bundle 里的同名行同样生效：
  // 这里留一份补丁，组装期与 `compose` 并成一条覆盖链。只收真的改了东西的行；
  // 未知 id 已经被忽略（只留 warning），不要让它进挂载通道。
  const rowOverrides: ComposeOverride[] = []
  for (const row of userRows) {
    if (!KNOWN_ROW_IDS.includes(row.id)) continue
    const patch = rowPatch(row)
    if (patch !== undefined) rowOverrides.push(patch)
  }
  return {
    name: typeof overrideName === 'string' ? overrideName : name,
    entry,
    dir: join(home, 'profiles', name),
    bundles,
    compose,
    rowOverrides: Object.freeze(rowOverrides),
    rows: resolved.rows,
    warnings: Object.freeze(warnings),
  }
}

/**
 * 校验清单里的 `entry`。
 *
 * 缺省 `chat`；只接受 {@link PROFILE_ENTRIES} 里的字符串。错误信息一次列出全部
 * 合法值——这是入口名写错时最需要看的东西，否则会误以为 profile 文件坏了。
 *
 * @param value - 清单里的 `entry` 字段。
 * @param where - 报错定位前缀。
 * @returns 校验后的入口。
 */
function parseEntry(value: unknown, where: string): ProfileEntry {
  if (value === undefined) return 'chat'
  if (typeof value !== 'string' || !(PROFILE_ENTRIES as readonly string[]).includes(value)) {
    const allowed = PROFILE_ENTRIES.map((entry) => `"${entry}"`).join(', ')
    throw new Error(`${where}: entry must be one of ${allowed}, got ${describeValue(value)}`)
  }
  return value as ProfileEntry
}

/**
 * 校验清单里的 `bundles`。
 *
 * 缺省或 `[]` 都取 {@link DEFAULT_BUNDLE_NAMES}：写成空数组表示“沿用默认
 * 顺序”，不是“一个 bundle 都不要”——后者组装不出 harness。显式列出时按顺序
 * 使用，重复名字保留（行仍按 id 去重）。
 *
 * @param value - 清单里的 `bundles` 字段。
 * @param where - 报错定位前缀。
 * @returns 要加载的 bundle 名。
 */
function parseBundles(value: unknown, where: string): readonly string[] {
  if (value === undefined) return DEFAULT_BUNDLE_NAMES
  if (!Array.isArray(value)) {
    throw new Error(`${where}: bundles must be an array of non-empty strings, got ${describeValue(value)}`)
  }
  for (const [index, item] of value.entries()) {
    if (typeof item !== 'string' || item.trim() === '') {
      throw new Error(`${where}: bundles[${index}] must be a non-empty string, got ${describeValue(item)}`)
    }
  }
  if (value.length === 0) return DEFAULT_BUNDLE_NAMES
  return Object.freeze([...value] as string[])
}

/**
 * 校验清单里的 `compose`。
 *
 * @param value - 清单里的 `compose` 字段。
 * @param where - 报错定位前缀。
 * @returns 逐条校验后的覆盖。
 */
function parseCompose(value: unknown, where: string): readonly ComposeOverride[] {
  if (value === undefined) return Object.freeze([])
  if (!Array.isArray(value)) {
    throw new Error(`${where}: compose must be an array of overrides, got ${describeValue(value)}`)
  }
  return Object.freeze(
    value.map((item, index) => parseComposeOverride(item, `${where}: compose[${index}]`)),
  )
}

/**
 * 按行 id 把用户覆盖叠到基线行上。
 *
 * 同 id 整行替换（不深合并 config）；`disabled: true` 删除该行；未知 id 忽略
 * 并记 warning。
 *
 * @param base - 基线行。
 * @param user - 用户行，按出现顺序生效。
 * @returns 最终行与被忽略项。
 */
export function resolveRows(base: readonly ProfileRow[], user: readonly ProfileRow[]): RowResolution {
  const byId = new Map<string, ProfileRow>()
  for (const row of base) byId.set(row.id, row)
  const warnings: string[] = []
  for (const row of user) {
    if (!KNOWN_ROW_IDS.includes(row.id)) {
      warnings.push(`unknown row "${row.id}" ignored`)
      continue
    }
    if (row.disabled === true) byId.delete(row.id)
    else byId.set(row.id, row)
  }
  return { rows: Object.freeze([...byId.values()]), warnings: Object.freeze(warnings) }
}

/**
 * 按 `compose` 覆盖把多个 bundle 的行叠加成一列。
 *
 * 先按 bundle 顺序展开 `rows` / `sessionRows`：同一 id 跨 bundle 重复时后出现的
 * 行替换前者，位置沿用首次出现。再按 `compose` 顺序打补丁：`disabled` 删除、
 * `config` 整行替换（不深合并）、`insert.before/after` 只重排已有行。覆盖指向
 * 不存在的行、或 insert 锚点不存在时只记 warning，不抛错——profile 是用户写的
 * 本地配置，坏一条不该让整个 harness 起不来。
 *
 * @param bundles - 已加载的 bundle，按叠加顺序排列。
 * @param overrides - 组装期覆盖，按出现顺序生效。
 * @returns 最终的组装行、会话行与被忽略的覆盖。
 */
export function resolveComposeRows<T = unknown, S = unknown>(
  bundles: readonly ProfileBundle<T, S>[],
  overrides: readonly ComposeOverride[] = [],
): ComposeResolution<T, S> {
  const rowMap = new Map<string, RowMount<T>>()
  for (const bundle of bundles) for (const row of bundle.rows) rowMap.set(row.id, row)
  const sessionMap = new Map<string, RowMount<S>>()
  for (const bundle of bundles) for (const row of bundle.sessionRows ?? []) sessionMap.set(row.id, row)

  const rows = [...rowMap.values()]
  const sessionRows = [...sessionMap.values()]
  const warnings: string[] = []
  for (const override of overrides) {
    // 两批行分开处理：覆盖只作用在出现该 id 的那一批上。
    const found = applyComposeOverride(rows, override, warnings)
      || applyComposeOverride(sessionRows, override, warnings)
    if (!found) warnings.push(`compose: unknown row "${override.id}" ignored`)
  }

  return {
    rows: Object.freeze(rows),
    sessionRows: Object.freeze(sessionRows),
    warnings: Object.freeze(warnings),
  }
}

/** `BASE_ROWS` 按 id 索引；用来判断一行是不是 createHarness 缺省本身。 */
const BASE_ROW_BY_ID: ReadonlyMap<string, ProfileRow> = new Map(
  BASE_ROWS.map((row) => [row.id, row] as const),
)

/**
 * 把一行用户行折成一条挂载补丁；没写 config 也没 disabled 时返回 undefined。
 * @param row - 用户行。
 * @returns 挂载补丁；没有可传播的字段时为 undefined。
 */
function rowPatch(row: ProfileRow): ComposeOverride | undefined {
  const hasConfig = row.config !== undefined && Object.keys(row.config).length > 0
  if (row.disabled !== true && !hasConfig) return undefined
  return Object.freeze({
    id: row.id,
    ...(row.disabled === true ? { disabled: true } : {}),
    ...(hasConfig ? { config: row.config } : {}),
  })
}

/**
 * 把最终行里“调用方改过”的行折成补丁，兜住手搓的 `ResolvedProfile`。
 *
 * `loadProfile()` 会预计算 `rowOverrides`；调用方自己拼 profile 时没有这个字段，
 * 或者展开旧 profile 后替换 `rows` 却留着旧的空数组。判定“改过”用对象身份：
 * `BASE_ROWS` 的行是模块级常量、`loadProfile()` 原样返回，所以没被替换的缺省行
 * 仍是同一个对象，不会把缺省值当成显式配置去压 CLI flag。
 *
 * @param rows - 最终行。
 * @returns 按行顺序排列的补丁；缺省行不出现在里面。
 */
function rowPatchesFromRows(rows: readonly ProfileRow[]): readonly ComposeOverride[] {
  const patches: ComposeOverride[] = []
  for (const row of rows) {
    if (BASE_ROW_BY_ID.get(row.id) === row) continue
    const patch = rowPatch(row)
    if (patch !== undefined) patches.push(patch)
  }
  return patches
}

/**
 * 把 profile 的 `rows[]` 补丁与 `compose[]` 并成一条覆盖链。
 *
 * `rows[]` 的 `config` / `disabled` 只对已加载 bundle 里真实存在的行生效：先按
 * 两批行的 id 过滤，`bundle` 里没有的 id（`route` / `retries` / `preset`）留在
 * 选项通道，不产生“unknown row” warning。过滤后 `rows[]` 的补丁排在前面，
 * `compose[]` 排在后面——后应用的胜，与 {@link resolveComposeRows} 的既有语义一致。
 *
 * 组装期（`composeHarness`）与 `--dump-config` 都走这一个函数，否则打印出来的
 * 行和真正挂载的行会各算一套。
 *
 * @param bundles - 已加载的 bundle，决定哪些行 id 可覆盖。
 * @param profile - 解析后的 profile；没有 profile 时返回空覆盖链。
 * @returns 交给 {@link resolveComposeRows} 的覆盖链。
 */
export function profileOverrides<T = unknown, S = unknown>(
  bundles: readonly ProfileBundle<T, S>[],
  profile: ResolvedProfile | undefined,
): readonly ComposeOverride[] {
  if (profile === undefined) return []
  const ids = new Set<string>()
  for (const bundle of bundles) {
    for (const row of bundle.rows) ids.add(row.id)
    for (const row of bundle.sessionRows ?? []) ids.add(row.id)
  }
  // 预计算字段优先；没有时（手搓 profile）从最终行派生。两种来源按 id 去重，
  // 后写的胜——与 resolveRows() 的“最后一次声明”一致。
  const patches = new Map<string, ComposeOverride>()
  for (const override of profile.rowOverrides ?? []) patches.set(override.id, override)
  for (const patch of rowPatchesFromRows(profile.rows)) {
    if (!patches.has(patch.id)) patches.set(patch.id, patch)
  }
  const fromRows = [...patches.values()].filter((override) => ids.has(override.id))
  return [...fromRows, ...profile.compose]
}

/**
 * 把一条覆盖打到一批行上。
 *
 * 只处理 `disabled` / `config` / `insert`；行 id 不在这一批里时返回 false，让
 * 调用方去另一批找。锚点缺失、insert 同时给了 before 与 after 都只记 warning。
 *
 * @param rows - 就地修改的行数组。
 * @param override - 一条覆盖。
 * @param warnings - 累积 warning 的数组。
 * @returns 这一批里有该 id 时为 true。
 */
function applyComposeOverride<R>(
  rows: RowMount<R>[],
  override: ComposeOverride,
  warnings: string[],
): boolean {
  const index = rows.findIndex((row) => row.id === override.id)
  if (index < 0) return false
  if (override.disabled === true) {
    rows.splice(index, 1)
    return true
  }
  if (override.config !== undefined) {
    rows[index] = { ...rows[index]!, config: Object.freeze({ ...override.config }) }
  }
  if (override.insert === undefined) return true
  const before = override.insert.before
  const after = override.insert.after
  if (before !== undefined && after !== undefined) {
    warnings.push(`compose: row "${override.id}" has both insert.before and insert.after; using before`)
  }
  const anchorId = before ?? after
  if (anchorId === undefined || anchorId === override.id) return true
  if (!rows.some((row) => row.id === anchorId)) {
    warnings.push(`compose: row "${override.id}" insert anchor "${anchorId}" not found; left in place`)
    return true
  }
  // 先删再按锚点当前位置插：锚点可能就在被移动行之后，索引会变。
  const [moved] = rows.splice(index, 1)
  const insertAt = rows.findIndex((row) => row.id === anchorId) + (before !== undefined ? 0 : 1)
  rows.splice(insertAt, 0, moved!)
  return true
}

/** {@link loadBundles} 的选项。 */
export interface LoadBundlesOptions {
  /** 替换动态 import；测试用来提供假模块，也用来验证错误路径。注入时跳过包解析与 engines 检查。 */
  readonly importModule?: (name: string) => Promise<unknown>
  /** 从哪个 profile 目录解析包名；安装流装进 `<baseDir>/node_modules` 的包靠它被找到。 */
  readonly baseDir?: string
  /** 宿主版本，用于 `engines.newHarness` 检查；缺省从仓库根 package.json 读。 */
  readonly hostVersion?: string
}

/**
 * 解析 bundle 入口文件 URL。
 *
 * 给了 `baseDir` 时先从 `<baseDir>/package.json` 用 `createRequire` 解析包名（安装
 * 进 profile 目录的包只在那里可见），失败再退回按调用方模块位置解析。两者都失败
 * 时返回 undefined，交给调用方 `import(name)` 报出原始错误。
 *
 * @param name - bundle 包名。
 * @param baseDir - profile 目录；省略时只按调用方位置解析。
 * @returns 入口文件的 URL；解析不到时为 undefined。
 */
function resolveBundleUrl(name: string, baseDir: string | undefined): string | undefined {
  if (baseDir !== undefined) {
    try {
      const file = createRequire(join(baseDir, 'package.json')).resolve(name)
      return pathToFileURL(file).href
    } catch {
      // 落到下面的 import.meta.resolve，让“包名写错”由真正的 import 报错。
    }
  }
  try {
    return import.meta.resolve(name)
  } catch {
    return undefined
  }
}

/**
 * 按名字顺序加载 bundle 包。
 *
 * 缺省用运行期 `import(name)`，因此 bundle 名是包名（例如
 * `@new-harness/bundle-core`），在 workspace 下按 node_modules 链接解析。给了
 * `baseDir` 时先按这个 profile 目录解析包名，安装进 `<home>/profiles/<name>` 的
 * bundle 因此可加载。模块需要导出 `profileBundle`，或者直接导出
 * `rows` / `sessionRows`。
 *
 * 加载后读该包自己的 package.json 做 `engines.newHarness` 检查：不兼容就抛错，
 * 错误里带包名、版本与 range。包清单定位不到时跳过检查（无从判断，不把
 * “找不到”当成不兼容）。注入了 `importModule` 时不做解析也不做 engines 检查，
 * 测试用这个口子给出假模块。
 *
 * 导入失败、没有导出、行非法都抛错，错误信息带 bundle 名——profile 写错包名
 * 是最常见的配置错误，指望它当场失败。
 *
 * @param names - bundle 包名，按叠加顺序排列。
 * @param options - 可注入的模块加载器、profile 目录与宿主版本。
 * @returns 与 `names` 一一对应的 bundle。
 */
export async function loadBundles<T = unknown, S = unknown>(
  names: readonly string[],
  options: LoadBundlesOptions = {},
): Promise<readonly ProfileBundle<T, S>[]> {
  const injected = options.importModule
  const hostVersion = options.hostVersion ?? resolveHostVersion()
  const bundles: ProfileBundle<T, S>[] = []
  for (const name of names) {
    let module: unknown
    if (injected !== undefined) {
      try {
        module = await injected(name)
      } catch (error) {
        throw new Error(`cannot load bundle "${name}": ${describeError(error)}`)
      }
    } else {
      const url = resolveBundleUrl(name, options.baseDir)
      try {
        module = url === undefined ? await import(name) : await import(url)
      } catch (error) {
        throw new Error(`cannot load bundle "${name}": ${describeError(error)}`)
      }
      const manifest = await locateBundleManifest(name, {
        ...(options.baseDir === undefined ? {} : { baseDir: options.baseDir }),
        ...(url === undefined ? {} : { entryUrl: url }),
      })
      const engines = checkBundleEngines(manifest, hostVersion)
      if (!engines.ok) {
        const version = isRecord(manifest) && typeof manifest.version === 'string' ? `@${manifest.version}` : ''
        throw new Error(`cannot load bundle "${name}"${version}: ${engines.reason}`)
      }
    }
    bundles.push(parseBundle<T, S>(module, name))
  }
  return Object.freeze(bundles)
}

/**
 * 把最终行映射成 `createHarness` 的能力选项。
 *
 * 被 disabled 的行跳过；未知 id 忽略；配置类型不对或出现未知键时抛错。
 *
 * @param rows - 最终行，通常来自 `loadProfile()` 或 `resolveRows()`。
 * @returns 能力选项；未出现的键表示交给 createHarness 的缺省。
 */
export function rowsToOptions(rows: readonly ProfileRow[]): ProfileOptions {
  const options: { -readonly [K in keyof ProfileOptions]: ProfileOptions[K] } = {}
  for (const row of rows) {
    if (row.disabled === true) continue
    Object.assign(options, rowOptions(row, `profile row "${row.id}"`))
  }
  return Object.freeze(options)
}

/**
 * 稳定序列化：对象键递归排序，数组保持原顺序。
 * @param value - 待序列化的值。
 * @returns 排序后的新值。
 */
function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => stableValue(item))
  if (isRecord(value)) {
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(value).sort(compareText)) sorted[key] = stableValue(value[key])
    return sorted
  }
  return value
}

/**
 * 把解析后的 profile 输出成稳定 JSON，供 `--dump-profile`。
 *
 * 输出 `{ name, entry, bundles, compose, rows, warnings }`。行按 id 排序、对象键
 * 递归排序、warning 排序，同一份内容每次得到同一字符串。`bundles` 与 `compose`
 * 保持声明顺序——它们是组装输入，重排会改变行为。
 *
 * @param profile - 解析后的 profile。
 * @returns 两个空格缩进的 JSON 文本，不含结尾换行。
 */
export function dumpProfile(profile: ResolvedProfile): string {
  const rows = [...profile.rows]
    .sort((left, right) => compareText(left.id, right.id))
    .map((row) => ({
      id: row.id,
      ...(row.disabled === true ? { disabled: true } : {}),
      ...(row.config === undefined ? {} : { config: row.config }),
    }))
  const compose = profile.compose.map((entry) => ({
    id: entry.id,
    ...(entry.disabled === undefined ? {} : { disabled: entry.disabled }),
    ...(entry.config === undefined ? {} : { config: entry.config }),
    ...(entry.insert === undefined ? {} : { insert: entry.insert }),
  }))
  const payload = {
    name: profile.name,
    entry: profile.entry,
    bundles: profile.bundles,
    compose,
    rows,
    warnings: [...profile.warnings].sort(compareText),
  }
  return JSON.stringify(stableValue(payload), null, 2)
}

/**
 * 把「最终要挂载的行」输出成稳定 JSON，供 `--dump-config`。
 *
 * 与 {@link dumpProfile} 的区别是它看组装后的结果，而不是清单：`compose.rows`
 * 已经过 `disabled` 剔除与 `insert` 重排，顺序就是真实挂载顺序，所以行不排序
 * ——重排结果本身就是这项输出的意义。`sessionRows` 只保留 id：会话行要等会话
 * 打开才挂，调用方只关心有哪些。对象键递归排序、warning 排序，同一份输入每次
 * 得到同一字符串。
 *
 * `entry` 不在这里输出：它属于清单，{@link dumpProfile} 已经带出来了。
 *
 * @param profile - 解析后的 profile：名字、目录、bundle 名与解析期 warning。
 * @param compose - `resolveComposeRows()` 的结果：最终两批行与组装期 warning。
 * @returns 两个空格缩进的 JSON 文本，不含结尾换行。
 */
export function dumpConfig(profile: ResolvedProfile, compose: ComposeResolution): string {
  const rows = compose.rows.map((row) => ({
    id: row.id,
    ...(row.config === undefined ? {} : { config: row.config }),
  }))
  const payload = {
    name: profile.name,
    ...(profile.dir === undefined ? {} : { dir: profile.dir }),
    bundles: profile.bundles,
    rows,
    sessionRows: compose.sessionRows.map((row) => row.id),
    profileWarnings: [...profile.warnings].sort(compareText),
    composeWarnings: [...compose.warnings].sort(compareText),
  }
  return JSON.stringify(stableValue(payload), null, 2)
}

/** 已加载、但没有声明 config schema 的行共用的 config 约束：任意对象。 */
const OBJECT_CONFIG_SCHEMA: Readonly<Record<string, unknown>> = Object.freeze({ type: 'object' })

/** 布尔能力行共用的 config schema：只有一个 `enabled`。 */
const ENABLED_CONFIG_SCHEMA: Readonly<Record<string, unknown>> = Object.freeze({
  type: 'object',
  properties: Object.freeze({ enabled: Object.freeze({ type: 'boolean', default: true }) }),
  additionalProperties: false,
})

/**
 * 能力行（`rows[]`）自己的 config schema，与 `rowOptions()` 的校验一一对应。
 *
 * `rows` 轨道的词汇表是本包定义的（见 {@link KNOWN_ROW_IDS}），schema 也留在
 * 本包，不去借用 bundle 行的 `configSchema`：同一个 id 在两条轨道上语义相同，
 * 但 track 的 owner 不同，混用会让 schema 随装入哪些 bundle 漂移。
 */
const CAPABILITY_CONFIG_SCHEMAS: Readonly<Record<string, Readonly<Record<string, unknown>>>> = Object.freeze({
  'system-prompt': Object.freeze({
    type: 'object',
    properties: Object.freeze({ text: Object.freeze({ type: 'string', minLength: 1 }) }),
    additionalProperties: false,
  }),
  route: Object.freeze({
    type: 'object',
    properties: Object.freeze({
      provider: Object.freeze({ type: 'string', minLength: 1 }),
      model: Object.freeze({ type: 'string', minLength: 1 }),
      reasoningEffort: Object.freeze({ type: 'string', minLength: 1 }),
      maxTokens: Object.freeze({ type: 'integer', minimum: 1 }),
      temperature: Object.freeze({ type: 'number', minimum: 0, maximum: 2 }),
      stop: Object.freeze({
        type: 'array',
        minItems: 1,
        items: Object.freeze({ type: 'string', minLength: 1 }),
      }),
    }),
    required: Object.freeze(['provider', 'model']),
    additionalProperties: false,
  }),
  compaction: Object.freeze({
    type: 'object',
    properties: Object.freeze({
      strategy: Object.freeze({ enum: Object.freeze(['basic', 'summary']) }),
      maxHistoryChars: Object.freeze({ type: 'integer', minimum: 0 }),
    }),
    additionalProperties: false,
  }),
  environment: ENABLED_CONFIG_SCHEMA,
  plugins: ENABLED_CONFIG_SCHEMA,
  memory: ENABLED_CONFIG_SCHEMA,
  'session-tools': ENABLED_CONFIG_SCHEMA,
  sandbox: Object.freeze({
    type: 'object',
    properties: Object.freeze({
      enabled: Object.freeze({ type: 'boolean', default: true }),
      kind: Object.freeze({ enum: Object.freeze(['local', 'windows-low', 'os']), default: 'local' }),
      access: Object.freeze({
        enum: Object.freeze(['read-only', 'workspace-write', 'danger-full-access']),
        default: 'workspace-write',
      }),
      deny: Object.freeze({
        type: 'array',
        items: Object.freeze({ type: 'string', minLength: 1 }),
      }),
    }),
    additionalProperties: false,
  }),
  lsp: ENABLED_CONFIG_SCHEMA,
  goal: ENABLED_CONFIG_SCHEMA,
  schedule: ENABLED_CONFIG_SCHEMA,
  feedback: ENABLED_CONFIG_SCHEMA,
  subagents: ENABLED_CONFIG_SCHEMA,
  team: ENABLED_CONFIG_SCHEMA,
  retries: Object.freeze({
    type: 'object',
    properties: Object.freeze({ retries: Object.freeze({ type: 'integer', minimum: 0, default: 0 }) }),
    additionalProperties: false,
  }),
  preset: Object.freeze({
    type: 'object',
    properties: Object.freeze({ name: Object.freeze({ type: 'string', minLength: 1 }) }),
    additionalProperties: false,
  }),
})

/**
 * 输出 `profile.json` 的 JSON Schema（draft 2020-12），供 `--dump-config-schema`。
 *
 * `rows[]` 的每个已知能力 id 一个 `oneOf` 分支：`id` 用 `const` 钉住，`config`
 * 用 {@link CAPABILITY_CONFIG_SCHEMAS} 里的字段级 schema。不在
 * {@link KNOWN_ROW_IDS} 里的 id 没有分支，因此被 schema 拒绝：加载器对这种行
 * 只记 warning 并忽略，但如果 schema 也给“未知 id + 任意 config”的回落分支，
 * 拼错的行在编辑器里看起来就是合法的——这里选择把错误暴露在编辑期。`entry`
 * 枚举 {@link PROFILE_ENTRIES}。
 *
 * `compose[]` 的每个已加载行 id 同样一个分支，`config` 用调用方传入的行自己的
 * `configSchema`，没有时回落到 `{ type: 'object' }`（这是“行没声明 schema”，
 * 不是“id 未知”）；未知 compose id 同样没有分支。`insert.before` /
 * `insert.after` 枚举所有已加载行的 id。`rows` 参数来自装入 bundle 之后、
 * `compose` 打补丁之前的两批行（挂载行与会话行），因为用打补丁之后的结果会把
 * “被自己禁用掉的行”从枚举里去掉，让一份合法清单在自己的 schema 下变成非法。
 * `insert` 要求 `before`/`after` 恰好出现一个，与清单校验一致。所有对象都
 * `additionalProperties: false`，写到文件里的拼写错误会在编辑器里直接标红。
 *
 * @param rows - 装入 bundle 后、compose 之前的行（两批合并），带各自的 config schema。
 * @returns 两个空格缩进的 JSON 文本，不含结尾换行。
 */
export function dumpConfigSchema(rows: readonly ConfigSchemaRow[]): string {
  const ids = [...new Set(rows.map((row) => row.id))].sort(compareText)
  const configSchemas = new Map<string, Readonly<Record<string, unknown>>>()
  for (const row of rows) {
    // 同一 id 跨 bundle 重复时以先声明的为准；没有 configSchema 的行回落到 object。
    if (!configSchemas.has(row.id)) {
      configSchemas.set(row.id, row.configSchema ?? OBJECT_CONFIG_SCHEMA)
    }
  }
  const insert = {
    type: 'object',
    properties: {
      before: { enum: ids },
      after: { enum: ids },
    },
    additionalProperties: false,
    oneOf: [{ required: ['before'] }, { required: ['after'] }],
  }
  /**
   * 造 `compose[]` 的一个 id 分支。
   * @param id - 该分支钉住的行 id。
   * @returns 该 id 的分支 schema。
   */
  const composeItem = (id: string): Record<string, unknown> => ({
    type: 'object',
    properties: {
      id: { const: id },
      disabled: { type: 'boolean' },
      config: configSchemas.get(id) ?? OBJECT_CONFIG_SCHEMA,
      insert,
    },
    required: ['id'],
    additionalProperties: false,
  })
  const composeItems: Record<string, unknown>[] = ids.map(composeItem)
  /**
   * 造 `rows[]` 的一个能力 id 分支。
   * @param id - 该分支钉住的能力行 id。
   * @returns 该 id 的分支 schema。
   */
  const rowItem = (id: string): Record<string, unknown> => ({
    type: 'object',
    properties: {
      id: { const: id },
      disabled: { type: 'boolean' },
      config: CAPABILITY_CONFIG_SCHEMAS[id] ?? OBJECT_CONFIG_SCHEMA,
    },
    required: ['id'],
    additionalProperties: false,
  })
  const rowItems: Record<string, unknown>[] = KNOWN_ROW_IDS.map(rowItem)
  const schema = {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    title: 'new-harness profile',
    type: 'object',
    properties: {
      name: { type: 'string', minLength: 1 },
      entry: { enum: [...PROFILE_ENTRIES] },
      bundles: { type: 'array', items: { type: 'string', minLength: 1 } },
      rows: { type: 'array', items: { oneOf: rowItems } },
      compose: { type: 'array', items: { oneOf: composeItems } },
    },
    additionalProperties: false,
  }
  return JSON.stringify(stableValue(schema), null, 2)
}

/** profile 文件事件到重读内容之间的缺省去抖窗口，毫秒。 */
const DEFAULT_PROFILE_DEBOUNCE_MS = 200

/** `fs.watchFile` 的缺省轮询间隔，毫秒。 */
const DEFAULT_PROFILE_POLL_MS = 1000

/** 一次 profile 内容变化。 */
export interface ProfileChangeEvent {
  /**
   * 40 位十六进制 revision。
   *
   * 正常读取时是 `profile.json` 内容的 sha1；读取失败（被删、被锁）时换成
   * 错误码 + mtime 的摘要，调用方据此知道“文件变了，但内容读不到”。
   */
  readonly revision: string
}

/** {@link watchProfile} 的去抖与轮询选项。 */
export interface WatchProfileOptions {
  /** 文件事件合并窗口，毫秒；缺省 200。一次写入引发的多个事件只回调一次。 */
  readonly debounceMs?: number
  /** `fs.watchFile` 的轮询间隔，毫秒；缺省 1000。`fs.watch` 不触发时靠它兜底。 */
  readonly pollMs?: number
}

/**
 * 从错误里取一个稳定错误码。
 * @param error - 捕获到的错误。
 * @returns `ENOENT` 等错误码；没有时返回 `error`。
 */
function errorCodeOf(error: unknown): string {
  return isRecord(error) && typeof error.code === 'string' ? error.code : 'error'
}

/**
 * 监听 `<profileDir>/profile.json`，内容变化时回调，返回幂等的停止函数。
 *
 * 进程内热重载的唯一入口：Web 用它监听当前 profile，CLI 不需要。三种情况都
 * 要能用：文件已存在、文件还不存在（等它被创建）、目录都还不存在（靠轮询等
 * 目录出现）。所以同时挂 `fs.watch(目录)` 与 `fs.watchFile(文件)`：前者给即时
 * 事件，后者在 `fs.watch` 不触发（Windows 上目录被替换、编辑器换文件句柄）时
 * 以 `pollMs` 轮询兜底。事件先按 `debounceMs` 合并，再读内容算 sha1；同内容
 * 不回调，所以“保存但没改”不会触发重载。
 *
 * 基线在函数返回前同步读一次，调用方拿到 stop 之后写入的任何内容都算变化，
 * 不会因为初始异步读取晚到而吞掉第一次回调。读取失败时仍回调，`revision`
 * 换成错误码 + mtime 的摘要，让调用方自己决定（Web 会保留旧 profile 并记
 * warning）。
 *
 * @param profileDir - profile 目录，`profile.json` 直接位于其下。
 * @param onChange - 内容变化时的回调；只在内容摘要变化后调用。
 * @param options - 去抖窗口与轮询间隔。
 * @returns `stop()`：清理 watcher 与轮询；可重复调用。
 */
export function watchProfile(
  profileDir: string,
  onChange: (event: ProfileChangeEvent) => void,
  options: WatchProfileOptions = {},
): () => void {
  const file = join(profileDir, 'profile.json')
  const debounceMs = options.debounceMs ?? DEFAULT_PROFILE_DEBOUNCE_MS
  const pollMs = options.pollMs ?? DEFAULT_PROFILE_POLL_MS
  let watcher: FSWatcher | undefined
  let debounceTimer: NodeJS.Timeout | undefined
  let stopped = false
  let refreshing = false
  let dirty = false

  /**
   * 同步读一次 revision，作为基线；读失败时用错误码 + mtime 兜底。
   * @returns 40 位十六进制摘要。
   */
  const readRevisionSync = (): string => {
    try {
      return createHash('sha1').update(readFileSync(file)).digest('hex')
    } catch (error) {
      let mtime = 0
      try {
        mtime = statSync(file).mtimeMs
      } catch {
        // 文件和目录都不存在：mtime 记 0，等文件出现后摘要必变。
      }
      return createHash('sha1').update(`${errorCodeOf(error)}:${mtime}`, 'utf8').digest('hex')
    }
  }

  /**
   * 异步读一次 revision；语义与同步版一致。
   * @returns 40 位十六进制摘要。
   */
  const readRevision = async (): Promise<string> => {
    try {
      return createHash('sha1').update(await readFile(file)).digest('hex')
    } catch (error) {
      const mtime = await stat(file).then((info) => info.mtimeMs).catch(() => 0)
      return createHash('sha1').update(`${errorCodeOf(error)}:${mtime}`, 'utf8').digest('hex')
    }
  }

  let lastRevision = readRevisionSync()

  /** 停掉目录监听；目录消失或宿主停止时调用。 */
  const stopWatching = (): void => {
    if (watcher === undefined) return
    watcher.close()
    watcher = undefined
  }

  /** 目录存在时挂上即时监听；不存在就继续靠轮询。 */
  const ensureWatching = (): void => {
    if (stopped || watcher !== undefined) return
    try {
      watcher = watch(profileDir, (_event, filename) => {
        const name = filename === null ? '' : String(filename)
        if (name !== '' && name !== 'profile.json') return
        schedule()
      })
      watcher.on('error', stopWatching)
    } catch {
      // 目录还不存在：watchFile 轮询会在文件出现时唤醒。
    }
  }

  /**
   * 去抖后重读内容；内容摘要变化才回调。
   * @returns 重读完成后 resolve。
   */
  const refresh = async (): Promise<void> => {
    if (stopped) return
    if (refreshing) {
      dirty = true
      return
    }
    refreshing = true
    try {
      do {
        dirty = false
        const revision = await readRevision()
        if (revision !== lastRevision) {
          lastRevision = revision
          onChange({ revision })
        }
      } while (dirty && !stopped)
    } finally {
      refreshing = false
      ensureWatching()
    }
  }

  /** 合并一次写入引发的多个事件。 */
  const schedule = (): void => {
    if (stopped) return
    if (debounceTimer !== undefined) clearTimeout(debounceTimer)
    debounceTimer = setTimeout(() => {
      debounceTimer = undefined
      void refresh()
    }, debounceMs)
    debounceTimer.unref()
  }

  /** 轮询回调：不区分事件类型，统一走去抖重读。 */
  const onPoll = (): void => {
    schedule()
  }

  const pollWatcher = watchFile(file, { interval: pollMs }, onPoll)
  pollWatcher.unref()
  ensureWatching()
  // 同步基线与监听注册之间若有写入，这次调度能补上。
  schedule()

  return (): void => {
    if (stopped) return
    stopped = true
    stopWatching()
    unwatchFile(file, onPoll)
    if (debounceTimer !== undefined) {
      clearTimeout(debounceTimer)
      debounceTimer = undefined
    }
  }
}

/** 挂载为 `ctx.profile` 的已解析 profile；入口不强制使用它。 */
export class ProfileService extends Service {
  /** 解析后的 profile，含行、名字与 warning。 */
  readonly resolved: ResolvedProfile
  /** 行映射出的能力选项。 */
  readonly options: ProfileOptions

  /**
   * @param ctx - 拥有该 service 的 context。
   * @param resolved - 已解析的 profile。
   */
  constructor(ctx: Context, resolved: ResolvedProfile) {
    super(ctx, 'profile')
    this.resolved = resolved
    this.options = rowsToOptions(resolved.rows)
  }

  /**
   * 当前 profile 的稳定 JSON。
   * @returns 与 `dumpProfile(this.resolved)` 相同的文本。
   */
  dump(): string {
    return dumpProfile(this.resolved)
  }
}

declare module 'cordis' {
  interface Context {
    /** 显式挂载的 profile；入口也可以直接使用纯函数而不管这个 service。 */
    profile: ProfileService
  }
}

export default ProfileService
