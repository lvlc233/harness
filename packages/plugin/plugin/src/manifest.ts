/**
 * 插件包清单：`<home>/plugins/<name>/plugin.json` 的解析与校验，以及 v1 需要的
 * 依赖版本范围匹配。
 *
 * 清单是插件包的**安装契约**：`name` 与目录名一致，`entry` 必须在包目录内，
 * `permissions.tools` 声明插件会注册的工具名（加载时与实际注册比对），
 * `permissions.services` 声明允许注册的服务名，`dependencies` 是其它插件包的
 * name + 版本范围。版本范围只实现常用子集，不假装是完整 semver；不认识的写法
 * 在加载/安装期直接报错。
 *
 * @module @new-harness/plugin/manifest
 */

import { readFile, stat } from 'node:fs/promises'
import { isAbsolute, relative, resolve } from 'node:path'
import { validatePluginConfigSchema } from './configuration.ts'
import type { PluginConfigSchema } from './configuration.ts'

/** 插件清单里的权限声明。 */
export interface PluginPermissions {
  /**
   * 插件声明会注册的工具名；加载时与实际注册的集合**精确比对**，多一个或少
   * 一个都让加载失败。空数组表示该插件不注册工具。
   */
  readonly tools: readonly string[]
  /**
   * 插件声明会注册的服务名。声明的服务可以注册，未声明的服务在注册点直接
   * 报错；与 `tools` 不同，声明了但没注册不算失败（服务可能按需提供）。
   * 缺省为空数组，表示插件不注册任何服务。
   */
  readonly services: readonly string[]
}

/** 一个插件包的清单。 */
export interface PluginManifest {
  /** 插件名；必须与包目录名一致。 */
  readonly name: string
  /** 插件版本，`MAJOR.MINOR.PATCH`（可带预发布后缀，比较时忽略）。 */
  readonly version: string
  /** 相对包目录的入口文件，必须以 `.mjs` 或 `.js` 结尾且留在包内。 */
  readonly entry: string
  /** 一行描述；可选。 */
  readonly description?: string
  /** 依赖的其它插件：name → 版本范围。 */
  readonly dependencies: Readonly<Record<string, string>>
  /** 声明要注册的工具名。 */
  readonly permissions: PluginPermissions
  /** Optional bounded non-secret parameters; absent means no configurable fields. */
  readonly configSchema?: PluginConfigSchema
}

/** 解析后的版本号（忽略预发布后缀）。 */
export type Semver = readonly [number, number, number]

/** 插件名与目录名的合法形状：普通名或 `@scope/name`。 */
const PLUGIN_NAME_PATTERN = /^(?:@[A-Za-z0-9][A-Za-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9._-]*$/

/**
 * 判断一个名字是否是合法的插件名（普通名或 npm 风格的 `@scope/name`）。
 * @param name - 待判定的名字。
 * @returns 合法时为 true。
 */
export function isPluginName(name: string): boolean {
  return PLUGIN_NAME_PATTERN.test(name)
}

/** 入口扩展名。 */
const ENTRY_EXTENSIONS = ['.mjs', '.js']

/**
 * 解析版本号。
 *
 * 只支持 `MAJOR.MINOR.PATCH` 与可选的 `-prerelease` / `+build` 后缀；比较时
 * 忽略后缀（README 的 Limitations 写明了这一点）。
 * @param version - 版本文本。
 * @returns 三段数字；形状不对时为 undefined。
 */
export function parseSemver(version: string): Semver | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.-]+)?$/.exec(version)
  if (match === null) return undefined
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  if (![major, minor, patch].every((value) => Number.isSafeInteger(value) && value >= 0)) return undefined
  return [major, minor, patch]
}

/**
 * 比较两个版本。
 * @param left - 左版本。
 * @param right - 右版本。
 * @returns 负数/零/正数，语义同 `Array.sort` 比较器。
 */
export function compareSemver(left: Semver, right: Semver): number {
  for (let index = 0; index < 3; index += 1) {
    const difference = left[index]! - right[index]!
    if (difference !== 0) return difference
  }
  return 0
}

/** 一个比较器：版本上界/下界或精确值。 */
interface Comparator {
  readonly operator: '>=' | '>' | '<=' | '<' | '='
  readonly version: Semver
}

/**
 * 解析单个版本范围 token。
 * @param token - `*`、`^1.2.3`、`~1.2.3`、`>=1.2.3` 或 `1.2.3`。
 * @returns 比较器数组；`*` 返回空数组表示任意版本；非法时 undefined。
 */
function parseRangeToken(token: string): readonly Comparator[] | undefined {
  if (token === '*' || token === 'x' || token === 'X') return []
  const operator = /^(>=|<=|>|<|=)?(.*)$/.exec(token)
  const prefix = operator?.[1] ?? ''
  const body = operator?.[2] ?? ''
  if (body.startsWith('^')) {
    const version = parseSemver(body.slice(1))
    if (version === undefined) return undefined
    const upper: Semver = version[0] > 0
      ? [version[0] + 1, 0, 0]
      : version[1] > 0
        ? [0, version[1] + 1, 0]
        : [0, 0, version[2] + 1]
    return [{ operator: '>=', version }, { operator: '<', version: upper }]
  }
  if (body.startsWith('~')) {
    const version = parseSemver(body.slice(1))
    if (version === undefined) return undefined
    return [{ operator: '>=', version }, { operator: '<', version: [version[0], version[1] + 1, 0] }]
  }
  const version = parseSemver(body)
  if (version === undefined) return undefined
  return [{ operator: prefix === '' ? '=' : prefix as Comparator['operator'], version }]
}

/**
 * 校验版本范围语法。
 * @param range - 范围文本。
 * @returns 合法时为 true。
 */
export function isValidRange(range: string): boolean {
  if (typeof range !== 'string' || range.trim() === '') return false
  const tokens = range.trim().split(/\s+/)
  return tokens.every((token) => parseRangeToken(token) !== undefined)
}

/**
 * 判断一个版本是否满足范围（多个空格分隔的 token 之间是 AND）。
 *
 * 注意：范围是 v1 的常用子集；`||`、区间写法 `1.2.3 - 2.0.0` 等不合法。
 * @param version - 实际版本。
 * @param range - 依赖声明的范围。
 * @returns 满足时为 true；任一侧形状不对时为 false。
 */
export function satisfiesRange(version: string, range: string): boolean {
  const parsed = parseSemver(version)
  if (parsed === undefined || !isValidRange(range)) return false
  for (const token of range.trim().split(/\s+/)) {
    const comparators = parseRangeToken(token)
    if (comparators === undefined) return false
    for (const comparator of comparators) {
      const relation = compareSemver(parsed, comparator.version)
      if (comparator.operator === '>=' && relation < 0) return false
      if (comparator.operator === '>' && relation <= 0) return false
      if (comparator.operator === '<=' && relation > 0) return false
      if (comparator.operator === '<' && relation >= 0) return false
      if (comparator.operator === '=' && relation !== 0) return false
    }
  }
  return true
}

/**
 * 校验原始 JSON 并构造清单。
 * @param raw - 解析后的 JSON 值。
 * @param directoryName - 包目录名；必须与 `name` 一致。
 * @returns 冻结的清单。
 */
export function validateManifest(raw: unknown, directoryName: string): PluginManifest {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('plugin.json must contain a JSON object')
  }
  const record = raw as Record<string, unknown>
  // 未知顶层字段必须报错：把 `permisions` / `dependecies` 这类拼写错误静默忽略，
  // 会让插件带着默认（空）权限或依赖加载，比直接失败危险得多。
  const knownKeys = new Set(['name', 'version', 'entry', 'description', 'dependencies', 'permissions', 'configSchema'])
  for (const key of Object.keys(record)) {
    if (!knownKeys.has(key)) {
      throw new Error(`plugin.json: unknown field "${key}"`)
    }
  }
  const name = record.name
  if (typeof name !== 'string' || !isPluginName(name)) {
    throw new Error('plugin.json: "name" must be a non-empty name matching [@scope/]name ([A-Za-z0-9][A-Za-z0-9._-]*)')
  }
  if (name !== directoryName) {
    throw new Error(`plugin.json: "name" is "${name}" but the package directory is "${directoryName}"`)
  }
  const version = record.version
  if (typeof version !== 'string' || parseSemver(version) === undefined) {
    throw new Error('plugin.json: "version" must be a semantic version such as "1.0.0"')
  }
  const entry = record.entry
  if (typeof entry !== 'string' || entry.trim() === '' || isAbsolute(entry)) {
    throw new Error('plugin.json: "entry" must be a relative path inside the package')
  }
  if (entry.split(/[\\/]/).includes('..')) {
    throw new Error('plugin.json: "entry" must stay inside the package directory')
  }
  if (!ENTRY_EXTENSIONS.some((extension) => entry.endsWith(extension))) {
    throw new Error(`plugin.json: "entry" must end with ${ENTRY_EXTENSIONS.join(' or ')}`)
  }
  const description = record.description
  if (description !== undefined && (typeof description !== 'string' || description.trim() === '')) {
    throw new Error('plugin.json: "description" must be a non-empty string when present')
  }
  const dependencies: Record<string, string> = {}
  if (record.dependencies !== undefined) {
    if (record.dependencies === null || typeof record.dependencies !== 'object' || Array.isArray(record.dependencies)) {
      throw new Error('plugin.json: "dependencies" must be an object of plugin name to version range')
    }
    for (const [dependency, range] of Object.entries(record.dependencies as Record<string, unknown>)) {
      if (!isPluginName(dependency)) {
        throw new Error(`plugin.json: dependency name "${dependency}" is invalid`)
      }
      if (typeof range !== 'string' || !isValidRange(range)) {
        throw new Error(`plugin.json: dependency "${dependency}" has an invalid version range`)
      }
      dependencies[dependency] = range
    }
  }
  const permissions = record.permissions
  if (permissions === null || typeof permissions !== 'object' || Array.isArray(permissions)) {
    throw new Error('plugin.json: "permissions" must be an object with a "tools" array')
  }
  const permissionKeys = new Set(['tools', 'services'])
  for (const key of Object.keys(permissions)) {
    if (!permissionKeys.has(key)) {
      throw new Error(`plugin.json: unknown field "permissions.${key}"`)
    }
  }
  const tools = readPermissionList(permissions, 'tools', true)
  const services = readPermissionList(permissions, 'services', false)
  return Object.freeze({
    name,
    version,
    entry,
    ...(description === undefined ? {} : { description }),
    dependencies: Object.freeze(dependencies),
    ...(record.configSchema === undefined ? {} : { configSchema: validatePluginConfigSchema(record.configSchema) }),
    permissions: Object.freeze({
      tools: Object.freeze(tools),
      services: Object.freeze(services),
    }),
  })
}

/**
 * 读一个权限名列表（`permissions.tools` / `permissions.services`）。
 * @param permissions - 已确认是对象的 permissions 字段。
 * @param key - 列表字段名。
 * @param required - 缺省时是否报错；`services` 缺省按空列表处理。
 * @returns 校验后的名字列表副本。
 */
function readPermissionList(permissions: object, key: 'tools' | 'services', required: boolean): string[] {
  const value = (permissions as Record<string, unknown>)[key]
  if (value === undefined && !required) return []
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string' || entry.trim() === '')) {
    throw new Error(`plugin.json: "permissions.${key}" must be an array of non-empty strings`)
  }
  if (new Set(value as string[]).size !== value.length) {
    throw new Error(`plugin.json: "permissions.${key}" must not contain duplicates`)
  }
  return [...value as string[]]
}

/**
 * 读一个插件包目录的清单，并检查入口文件存在。
 * @param packageDir - 包目录绝对路径。
 * @param directoryName - 包目录名。
 * @returns 清单。
 */
export async function readPackageManifest(packageDir: string, directoryName: string): Promise<PluginManifest> {
  let text: string
  try {
    text = await readFile(resolve(packageDir, 'plugin.json'), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`plugin.json is missing in "${packageDir}"`)
    }
    throw error
  }
  let raw: unknown
  try {
    raw = JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch (error) {
    throw new Error(`plugin.json in "${packageDir}" is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
  const manifest = validateManifest(raw, directoryName)
  const entryPath = resolve(packageDir, manifest.entry)
  const rel = relative(resolve(packageDir), entryPath)
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`plugin.json: entry "${manifest.entry}" escapes the package directory`)
  }
  try {
    const info = await stat(entryPath)
    if (!info.isFile()) throw new Error(`entry "${manifest.entry}" is not a file`)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`plugin.json: entry "${manifest.entry}" does not exist`)
    }
    throw error
  }
  return manifest
}
