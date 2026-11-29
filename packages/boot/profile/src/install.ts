/**
 * profile 目录的安装流：在 `<home>/profiles/<name>/` 里装 bundle 包、按
 * `engines.newHarness` 检查宿主兼容性、不兼容就回滚，并把包名写回 profile.json。
 *
 * 这里只管目录、package.json 与 profile.json，不组装 harness，也不 import bundle
 * 包。bundle 的加载仍在 `index.ts` 的 `loadBundles()`；本模块给它提供定位包清单
 * （`locateBundleManifest`）与判定 engines（`checkBundleEngines`）的函数。
 *
 * 包管理器默认 npm。本机的 pnpm 是 corepack shim：调用它可能尝试联网下载并把
 * `packageManager` 写进当前目录的 package.json，所以 pnpm 只在调用方显式选择时
 * 使用，风险写在 README。
 *
 * @module @new-harness/profile/install
 */

import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, readFile, readdir, rmdir, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, resolve as resolvePath } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import semver from 'semver'
import { assertProfileName, DEFAULT_BUNDLE_NAMES, DEFAULT_PROFILE_NAME, stripBom } from './shared.ts'

/** 支持的包管理器；默认 npm。 */
export type PackageManager = 'npm' | 'pnpm'

/** `checkBundleEngines()` 的结果。 */
export type BundleEnginesCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string }

/**
 * `ensureProfilePackage()` 的结果。
 */
export interface EnsureProfilePackageResult {
  /** profile 目录里 package.json 的绝对路径。 */
  readonly path: string
  /** 本次调用是否新建了该文件。 */
  readonly created: boolean
}

/** `installBundle()` 的选项。 */
export interface InstallBundleOptions {
  /** harness home；profile 目录是 `<home>/profiles/<profile>/`。 */
  readonly home: string
  /** profile 名，决定安装目录。 */
  readonly profile: string
  /** 要安装的包 spec：包名、版本范围或本地路径。 */
  readonly spec: string
  /** 包管理器；缺省 npm。 */
  readonly packageManager?: PackageManager
  /** 宿主版本；缺省从仓库根 package.json 读。测试注入固定值。 */
  readonly hostVersion?: string
}

/** `installBundle()` 的结果：装上的包名、版本与声明的 engines range。 */
export interface InstalledBundle {
  /** 包名。 */
  readonly name: string
  /** 包版本；package.json 里没写时为 undefined。 */
  readonly version?: string
  /** 声明的 `engines.newHarness` range；未声明时为 undefined。 */
  readonly engines?: string
}

/** `removeBundle()` 的选项。 */
export interface RemoveBundleOptions {
  /** harness home；profile 目录是 `<home>/profiles/<profile>/`。 */
  readonly home: string
  /** profile 名，决定卸载目录。 */
  readonly profile: string
  /** 要卸载的包名。 */
  readonly name: string
  /** 包管理器；缺省 npm。 */
  readonly packageManager?: PackageManager
}

/** `syncProfile()` 的选项。 */
export interface SyncProfileOptions {
  /** 包管理器；缺省 npm。 */
  readonly packageManager?: PackageManager
}

/** `syncProfile()` 的结果：从 profile 目录解析到的 bundle 与解析不到的警告。 */
export interface SyncProfileResult {
  /** 安装后能从 profile 目录解析到的 bundle 名，保持清单顺序。 */
  readonly installed: readonly string[]
  /** 解析不到的 bundle；只提示，不抛错。 */
  readonly warnings: readonly string[]
}

/** `locateBundleManifest()` 的选项。 */
export interface LocateBundleManifestOptions {
  /** 已解析出的入口文件 URL；给了就从它向上找同名的 package.json。 */
  readonly entryUrl?: string
  /** profile 目录；给了就先直接读它的 `node_modules/<name>/package.json`。 */
  readonly baseDir?: string
}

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
 * 把任意值压成可放进错误信息的短文本。
 * @param value - 任意值。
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
 * 读一个对象上的字符串字段。
 * @param value - 待读取的对象。
 * @param key - 字段名。
 * @returns 非空字符串字段；不存在或类型不对时为 undefined。
 */
function stringField(value: unknown, key: string): string | undefined {
  if (!isRecord(value)) return undefined
  const field = value[key]
  return typeof field === 'string' && field !== '' ? field : undefined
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
    for (const key of Object.keys(value).sort()) sorted[key] = stableValue(value[key])
    return sorted
  }
  return value
}

/**
 * 读一个 JSON 文件；文件不存在时返回 undefined。
 * @param file - 文件路径。
 * @returns 解析后的值；不存在时为 undefined。
 * @throws 读取失败（非 ENOENT）或内容不是合法 JSON 时。
 */
async function readJsonIfExists(file: string): Promise<unknown | undefined> {
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if (isNotFound(error)) return undefined
    throw new Error(`cannot read ${file}: ${describeError(error)}`)
  }
  try {
    return JSON.parse(stripBom(text))
  } catch (error) {
    throw new Error(`${file} is not valid JSON: ${describeError(error)}`)
  }
}

/**
 * 拼 profile 目录：`<home>/profiles/<name>`。
 * @param home - harness home。
 * @param name - profile 名。
 * @returns 目录路径。
 */
function profileDirectory(home: string, name: string): string {
  return join(home, 'profiles', name)
}

/**
 * 读 profile 目录里的 package.json，缺 dependencies 时返回空表。
 * @param value - package.json 的内容。
 * @returns 包名到 spec 的映射。
 */
function dependenciesOf(value: unknown): Readonly<Record<string, string>> {
  const dependencies: Record<string, string> = {}
  if (!isRecord(value) || !isRecord(value.dependencies)) return dependencies
  for (const [name, spec] of Object.entries(value.dependencies)) {
    if (typeof spec === 'string') dependencies[name] = spec
  }
  return dependencies
}

/**
 * 解析本地路径 spec 指向的目录。
 * @param spec - `installBundle()` 收到的 spec。
 * @param dir - 相对路径的基准目录（profile 目录）。
 * @returns 本地目录的绝对路径；不是本地路径 spec 时为 undefined。
 */
function localDirectoryOf(spec: string, dir: string): string | undefined {
  const raw = spec.startsWith('file:') ? spec.slice('file:'.length) : spec
  if (raw === '') return undefined
  const absolute = isAbsolute(raw)
  const relative = raw.startsWith('./') || raw.startsWith('../') || raw.startsWith('.\\') || raw.startsWith('..\\')
  if (!absolute && !relative) return undefined
  return absolute ? raw : resolvePath(dir, raw)
}

/**
 * 把相对路径 spec 解析成绝对路径；包名 spec 原样返回。
 *
 * `npm install` 在 profile 目录里执行，相对路径会按 profile 目录解析；调用方
 * 传进来的相对路径是相对自己的 cwd 的，所以必须先绝对化再交给包管理器。
 *
 * @param spec - `installBundle()` 收到的 spec。
 * @param cwd - 解析相对路径的基准目录（通常是 process.cwd()）。
 * @returns 绝对化后的本地 spec；不是本地路径时原样返回。
 */
export function absoluteLocalSpec(spec: string, cwd: string): string {
  const prefixed = spec.startsWith('file:')
  const raw = prefixed ? spec.slice('file:'.length) : spec
  const looksLocal = isAbsolute(raw)
    || raw.startsWith('./') || raw.startsWith('../') || raw.startsWith('.\\') || raw.startsWith('..\\')
    || raw.includes('\\')
    || (raw.includes('/') && !raw.startsWith('@'))
  if (!looksLocal) return spec
  const absolute = isAbsolute(raw) ? raw : resolvePath(cwd, raw)
  return prefixed ? `file:${absolute}` : absolute
}

/**
 * 从 npm spec 里读出包名（`@scope/name@^1` → `@scope/name`）。
 * @param spec - 包 spec。
 * @returns 包名；解析不出时为 undefined。
 */
function packageNameOf(spec: string): string | undefined {
  if (spec.startsWith('@')) return /^(@[^/@]+\/[^/@]+)/.exec(spec)?.[1]
  const name = /^([^@]+)/.exec(spec)?.[1]?.trim()
  return name === undefined || name === '' ? undefined : name
}

/**
 * 找 spec 对应的包名：本地路径读目标 package.json，其余按 npm spec 解析。
 * @param spec - 包 spec。
 * @param dir - profile 目录。
 * @returns 包名；都解析不出时为 undefined。
 */
async function resolveSpecName(spec: string, dir: string): Promise<string | undefined> {
  const local = localDirectoryOf(spec, dir)
  if (local !== undefined) {
    return stringField(await readJsonIfExists(join(local, 'package.json')), 'name')
  }
  return packageNameOf(spec)
}

/**
 * 拒绝看起来像命令行 flag 的 spec 或包名，避免被包管理器当作自身选项。
 * @param value - 待检查的 spec 或包名。
 * @param what - 报错时的称呼。
 */
function assertNotFlag(value: string, what: string): void {
  if (value.startsWith('-')) {
    throw new Error(`${what} "${value}" must not start with "-"`)
  }
}

/** 包管理器的可执行文件与前置参数。 */
interface PackageManagerCommand {
  /** 直接执行的可执行文件。 */
  readonly file: string
  /** 放在用户参数前面的固定参数（npm-cli.js 这种脚本入口）。 */
  readonly prefixArgs: readonly string[]
  /** 是否交给 shell 解析。 */
  readonly shell: boolean
}

/**
 * 解析包管理器命令。
 *
 * npm 优先用当前 node 跑 `npm-cli.js`：Windows 上直接 spawn `npm.cmd` 会报
 * EINVAL（Node 对 .cmd/.bat 要求 shell），而走 shell 又要把用户 spec 拼进命令行。
 * 找不到 npm-cli.js 时才退回同名命令加 shell。pnpm 只走命令名加 shell——它是
 * 显式选择才有风险的路径，README 已写明。
 *
 * @param packageManager - 包管理器。
 * @returns 可执行的命令与是否用 shell。
 */
function resolvePackageManager(packageManager: PackageManager): PackageManagerCommand {
  if (packageManager === 'pnpm') {
    return { file: 'pnpm', prefixArgs: [], shell: true }
  }
  const fromNpm = process.env.npm_execpath
  if (fromNpm !== undefined && /npm-cli\.(cjs|mjs)$/.test(fromNpm) && existsSync(fromNpm)) {
    return { file: process.execPath, prefixArgs: [fromNpm], shell: false }
  }
  const bundled = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
  if (existsSync(bundled)) return { file: process.execPath, prefixArgs: [bundled], shell: false }
  return { file: 'npm', prefixArgs: [], shell: true }
}

/**
 * 在 profile 目录里执行一条包管理器命令。
 *
 * 失败时把 stderr（没有时用 stdout）带进错误信息：安装失败最常见的原因是
 * spec 不存在或本地路径写错，用户需要看到包管理器自己的话。
 *
 * @param packageManager - 包管理器。
 * @param args - 传给包管理器的参数。
 * @param dir - 工作目录（profile 目录）。
 * @throws 命令无法启动、超时或退出码非 0 时。
 */
function runPackageManager(packageManager: PackageManager, args: readonly string[], dir: string): void {
  const command = resolvePackageManager(packageManager)
  const result = spawnSync(command.file, [...command.prefixArgs, ...args], {
    cwd: dir,
    encoding: 'utf8',
    shell: command.shell,
    windowsHide: true,
    timeout: 120_000,
    env: {
      ...process.env,
      npm_config_audit: 'false',
      npm_config_fund: 'false',
      npm_config_ignore_scripts: 'true',
      npm_config_update_notifier: 'false',
    },
  })
  if (result.error !== undefined) {
    throw new Error(`failed to run ${packageManager} ${args[0] ?? ''}: ${describeError(result.error)}`)
  }
  if (result.status !== 0) {
    const detail = (result.stderr ?? '').trim() || (result.stdout ?? '').trim() || `exit code ${result.status ?? 'null'}`
    throw new Error(`${packageManager} ${args[0] ?? ''} failed in ${dir}: ${detail}`)
  }
}

/**
 * 读已安装 bundle 的 package.json：先看 profile 的 node_modules，再顺着入口文件向上找。
 * @param dir - profile 目录。
 * @param name - bundle 包名。
 * @returns 包清单内容。
 * @throws 找不到包清单时。
 */
async function readInstalledManifest(dir: string, name: string): Promise<unknown> {
  const direct = await readJsonIfExists(join(dir, 'node_modules', ...name.split('/'), 'package.json'))
  if (direct !== undefined) return direct
  let entryUrl: string | undefined
  try {
    entryUrl = pathToFileURL(createRequire(join(dir, 'package.json')).resolve(name)).href
  } catch {
    entryUrl = undefined
  }
  const located = await locateBundleManifest(name, { ...(entryUrl === undefined ? {} : { entryUrl }) })
  if (located === undefined) {
    throw new Error(`cannot read package.json for installed bundle "${name}" in ${dir}`)
  }
  return located
}

/**
 * 回滚一次 install：卸掉新增/变化的包，变化过的包再装回原来的 spec。
 * @param packageManager - 包管理器。
 * @param dir - profile 目录。
 * @param before - 安装前的 dependencies。
 * @param added - 本次新增的包名。
 * @param updated - 本次 spec 变化的包名。
 * @returns 回滚失败时的错误文本；回滚干净时为 undefined。
 */
function rollbackInstall(
  packageManager: PackageManager,
  dir: string,
  before: Readonly<Record<string, string>>,
  added: readonly string[],
  updated: readonly string[],
): string | undefined {
  const names = [...added, ...updated]
  if (names.length === 0) return undefined
  try {
    runPackageManager(packageManager, ['uninstall', '--no-audit', '--no-fund', '--ignore-scripts', ...names], dir)
    const restore = updated
      .map((name) => before[name])
      .filter((spec): spec is string => spec !== undefined)
    if (restore.length > 0) {
      runPackageManager(packageManager, ['install', '--no-audit', '--no-fund', '--ignore-scripts', ...restore], dir)
    }
    return undefined
  } catch (error) {
    return describeError(error)
  }
}

/**
 * 读 profile 清单：文件不存在时返回 undefined。
 * @param file - profile.json 路径。
 * @returns 清单内容；不存在时为 undefined。
 * @throws 文件不是合法 JSON 或顶层不是对象时。
 */
async function readManifestFile(file: string): Promise<Record<string, unknown> | undefined> {
  const value = await readJsonIfExists(file)
  if (value === undefined) return undefined
  if (!isRecord(value)) throw new Error(`profile ${file} must be a JSON object, got ${describeValue(value)}`)
  return value
}

/**
 * 读清单里的 `bundles`，缺省或空数组都取 {@link DEFAULT_BUNDLE_NAMES}。
 * @param value - 清单对象。
 * @param where - 报错定位前缀。
 * @returns 生效的 bundle 名。
 * @throws `bundles` 不是非空字符串数组时。
 */
function manifestBundles(value: Record<string, unknown>, where: string): readonly string[] {
  const raw = value.bundles
  if (raw === undefined) return DEFAULT_BUNDLE_NAMES
  if (!Array.isArray(raw)) {
    throw new Error(`${where}: bundles must be an array of non-empty strings, got ${describeValue(raw)}`)
  }
  for (const [index, item] of raw.entries()) {
    if (typeof item !== 'string' || item.trim() === '') {
      throw new Error(`${where}: bundles[${index}] must be a non-empty string, got ${describeValue(item)}`)
    }
  }
  if (raw.length === 0) return DEFAULT_BUNDLE_NAMES
  return raw as readonly string[]
}

/**
 * 稳定写回清单：对象键递归排序、两空格缩进、结尾换行。
 * @param file - profile.json 路径。
 * @param value - 要写入的清单。
 */
async function writeManifestFile(file: string, value: Record<string, unknown>): Promise<void> {
  await writeFile(file, JSON.stringify(stableValue(value), null, 2) + '\n', 'utf8')
}

/**
 * 从 profile 包所在位置向上找 `name === 'new-harness'` 的 package.json，读它的 version。
 *
 * 找不到时回退 `process.env.NEW_HARNESS_VERSION ?? '0.0.0'`——脱离了仓库（比如
 * 单独安装 profile 包）就没有宿主版本可读，engines 检查只能拿到一个占位值。
 *
 * @returns 宿主版本字符串。
 */
export function resolveHostVersion(): string {
  let dir = import.meta.dirname
  for (;;) {
    const file = join(dir, 'package.json')
    if (existsSync(file)) {
      try {
        const value: unknown = JSON.parse(readFileSync(file, 'utf8'))
        if (isRecord(value) && value.name === 'new-harness' && typeof value.version === 'string') {
          return value.version
        }
      } catch {
        // 坏 package.json 只跳过，继续向上找真正的仓库根。
      }
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return process.env.NEW_HARNESS_VERSION ?? '0.0.0'
}

/**
 * 按 `engines.newHarness` 判断 bundle 与宿主是否兼容。
 *
 * 未声明、`engines` 不是对象、`engines.newHarness` 缺失都视为兼容——默认的三个
 * workspace bundle 没有这个字段，按“未声明=兼容”处理。声明了就必须是合法
 * semver range，并且宿主版本落在 range 内。
 *
 * @param pkgJson - bundle 的 package.json 内容。
 * @param hostVersion - 宿主版本。
 * @returns 兼容时 `{ ok: true }`；否则 `{ ok: false, reason }`。
 */
export function checkBundleEngines(pkgJson: unknown, hostVersion: string): BundleEnginesCheck {
  if (!isRecord(pkgJson)) return { ok: true }
  const engines = pkgJson.engines
  if (engines === undefined) return { ok: true }
  if (!isRecord(engines)) {
    return { ok: false, reason: `engines must be an object, got ${describeValue(engines)}` }
  }
  const range = engines.newHarness
  if (range === undefined) return { ok: true }
  if (typeof range !== 'string' || range.trim() === '') {
    return { ok: false, reason: `engines.newHarness must be a non-empty string, got ${describeValue(range)}` }
  }
  if (semver.validRange(range) === null) {
    return { ok: false, reason: `engines.newHarness "${range}" is not a valid semver range` }
  }
  if (!semver.satisfies(hostVersion, range)) {
    return { ok: false, reason: `requires engines.newHarness "${range}" but the host is ${hostVersion}` }
  }
  return { ok: true }
}

/**
 * 定位 bundle 包自己的 package.json，用来读 `engines` 与 `version`。
 *
 * 先看 `<baseDir>/node_modules/<name>/package.json`（安装流刚写完的布局），找不到
 * 再顺着入口文件目录向上找 `name` 匹配的 package.json。两条都失败时返回
 * undefined：调用方据此跳过 engines 检查，而不是把“定位不到”当成不兼容。
 *
 * @param name - bundle 包名。
 * @param options - 入口 URL 与 profile 目录。
 * @returns 包清单内容；定位不到时为 undefined。
 */
export async function locateBundleManifest(
  name: string,
  options: LocateBundleManifestOptions = {},
): Promise<unknown | undefined> {
  if (options.baseDir !== undefined) {
    const direct = await readJsonIfExists(join(options.baseDir, 'node_modules', ...name.split('/'), 'package.json'))
    if (direct !== undefined) return direct
  }
  if (options.entryUrl === undefined) return undefined
  let dir: string
  try {
    dir = dirname(fileURLToPath(options.entryUrl))
  } catch {
    return undefined
  }
  for (;;) {
    const value = await readJsonIfExists(join(dir, 'package.json'))
    if (isRecord(value) && value.name === name) return value
    const parent = dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

/**
 * 确保 profile 目录里有 package.json；有则不动。
 *
 * 新写的清单是 `{ name: "new-harness-profile-<name>", private: true, type: "module" }`：
 * `private` 防止误发布，`type: "module"` 让 ESM 的 bundle 包在 profile 目录里
 * 按 ESM 解析。
 *
 * @param dir - profile 目录。
 * @param name - profile 名，用来生成清单里的包名。
 * @returns 清单路径与是否新建。
 * @throws profile 名非法、已有 package.json 不是合法 JSON 时。
 */
export async function ensureProfilePackage(dir: string, name: string): Promise<EnsureProfilePackageResult> {
  assertProfileName(name)
  const file = join(dir, 'package.json')
  const existing = await readJsonIfExists(file)
  if (existing !== undefined) return { path: file, created: false }
  await mkdir(dir, { recursive: true })
  const pkg = { name: `new-harness-profile-${name}`, private: true, type: 'module' }
  await writeFile(file, JSON.stringify(pkg, null, 2) + '\n', 'utf8')
  return { path: file, created: true }
}

/**
 * 在 profile 目录里安装一个 bundle 包，检查 engines，并把包名写回 `bundles`。
 *
 * 步骤：确保 profile 目录与 package.json → 在当前目录执行
 * `<pm> install --no-audit --no-fund --ignore-scripts <spec>` → 从 package.json 的
 * dependencies 找出新增/变化的包名（本地路径 spec 读目标 package.json 的 name）
 * → 逐个读包清单做 engines 检查 → 不兼容就 uninstall 回滚并抛错 → 兼容则把包名
 * 追加进 profile.json 的 `bundles`（保留其它字段，稳定写回）。
 *
 * `bundles` 缺省时先按默认的 core → tools → host 展开再追加：安装是“加一个
 * bundle”，不是“把默认组合替换成一个”。`[]` 与缺省同义。
 *
 * @param options - home、profile、spec 与包管理器。
 * @returns 装上的包名、版本与声明的 engines range。
 * @throws profile 名或 spec 非法、包管理器失败、engines 不兼容（已回滚）时。
 */
export async function installBundle(options: InstallBundleOptions): Promise<InstalledBundle> {
  const profileName = options.profile
  assertProfileName(profileName)
  const spec = options.spec.trim()
  if (spec === '') throw new Error('installBundle needs a package spec')
  assertNotFlag(spec, 'package spec')
  const packageManager = options.packageManager ?? 'npm'
  const hostVersion = options.hostVersion ?? resolveHostVersion()
  const dir = profileDirectory(options.home, profileName)
  const pkg = await ensureProfilePackage(dir, profileName)
  const before = dependenciesOf(await readJsonIfExists(pkg.path))
  // 相对路径按调用方 cwd 绝对化，否则 npm 会拿 profile 目录当基准。
  const installSpec = absoluteLocalSpec(spec, process.cwd())
  // 先解析 spec 对应的包名：本地路径读取失败要在动手安装之前失败，否则会留下
  // 一个已安装但没写进 bundles 的半成品。
  const requested = await resolveSpecName(installSpec, dir)

  runPackageManager(packageManager, ['install', '--no-audit', '--no-fund', '--ignore-scripts', installSpec], dir)

  const after = dependenciesOf(await readJsonIfExists(pkg.path))
  const added = Object.keys(after).filter((name) => before[name] === undefined)
  const updated = Object.keys(after).filter((name) => before[name] !== undefined && before[name] !== after[name])
  const names = [...added, ...updated]
  if (requested !== undefined && !names.includes(requested)) names.push(requested)
  if (names.length === 0) {
    throw new Error(`installed "${spec}" but ${pkg.path} lists no dependency for it`)
  }

  const manifests = new Map<string, unknown>()
  for (const name of names) manifests.set(name, await readInstalledManifest(dir, name))
  for (const name of names) {
    const manifest = manifests.get(name)
    const check = checkBundleEngines(manifest, hostVersion)
    if (check.ok) continue
    const version = stringField(manifest, 'version')
    const rollbackError = rollbackInstall(packageManager, dir, before, added, updated)
    const suffix = rollbackError === undefined ? 'rolled back' : `rollback failed: ${rollbackError}`
    throw new Error(`bundle "${name}"${version === undefined ? '' : `@${version}`} ${check.reason}; ${suffix}`)
  }

  const profileFile = join(dir, 'profile.json')
  const manifest = await readManifestFile(profileFile) ?? {}
  const bundles = [...manifestBundles(manifest, profileFile)]
  for (const name of names) if (!bundles.includes(name)) bundles.push(name)
  await writeManifestFile(profileFile, { ...manifest, bundles })

  const primary = requested !== undefined && names.includes(requested) ? requested : names[names.length - 1]!
  const installed = manifests.get(primary)
  const version = stringField(installed, 'version')
  const engines = isRecord(installed) ? stringField(installed.engines, 'newHarness') : undefined
  return {
    name: primary,
    ...(version === undefined ? {} : { version }),
    ...(engines === undefined ? {} : { engines }),
  }
}

/**
 * 从 profile 卸载一个 bundle 包，并从 `bundles` 里移除。
 *
 * package.json 存在时才执行 uninstall；profile 目录还没初始化时直接返回 false，
 * 不为了卸载去建目录。卸载后清掉残留：空的 `node_modules/@scope` 目录，以及
 * package-lock.json 里该包的 extraneous 条目（本地路径依赖会在 lock 里留一条
 * 指向源目录的残渣）。返回值只表示“清单里原本有它并被移除了”，因为 npm 卸载
 * 一个本来就没装的包也算成功。
 *
 * @param options - home、profile、包名与包管理器。
 * @returns 是否从 profile.json 的 `bundles` 里移除了该包名。
 * @throws profile 名或包名非法、卸载命令失败、清单非法时。
 */
export async function removeBundle(options: RemoveBundleOptions): Promise<boolean> {
  const profileName = options.profile
  assertProfileName(profileName)
  const name = options.name.trim()
  if (name === '') throw new Error('removeBundle needs a bundle package name')
  assertNotFlag(name, 'bundle name')
  const dir = profileDirectory(options.home, profileName)
  const profileFile = join(dir, 'profile.json')
  const manifest = await readManifestFile(profileFile)
  const bundles = manifest === undefined ? DEFAULT_BUNDLE_NAMES : manifestBundles(manifest, profileFile)
  const listed = bundles.includes(name)
  if (await readJsonIfExists(join(dir, 'package.json')) !== undefined) {
    runPackageManager(options.packageManager ?? 'npm', ['uninstall', '--no-audit', '--no-fund', '--ignore-scripts', name], dir)
    await cleanupAfterRemove(dir, name)
  }
  if (!listed) return false
  await writeManifestFile(profileFile, { ...(manifest ?? {}), bundles: bundles.filter((entry) => entry !== name) })
  return true
}

/**
 * 列出 profile 清单声明的 bundle 名。
 *
 * 清单不存在、没有 `bundles` 或 `bundles: []` 时返回 {@link DEFAULT_BUNDLE_NAMES}，
 * 与 `loadProfile()` 的缺省一致。
 *
 * @param home - harness home。
 * @param profile - profile 名；缺省 `default`。
 * @returns 生效的 bundle 名。
 * @throws profile 名非法、清单不是合法 JSON 或 `bundles` 形状不对时。
 */
export async function listProfileBundles(
  home: string,
  profile: string = DEFAULT_PROFILE_NAME,
): Promise<readonly string[]> {
  assertProfileName(profile)
  const file = join(profileDirectory(home, profile), 'profile.json')
  const manifest = await readManifestFile(file)
  return manifest === undefined ? DEFAULT_BUNDLE_NAMES : manifestBundles(manifest, file)
}

/**
 * 判断一个 bundle 包能不能从 profile 目录解析到。
 *
 * 与 `loadBundles({ baseDir })` 用同一套解析：先按 profile 的 package.json 找到
 * 入口文件，再顺着入口定位包清单。安装进 profile `node_modules` 的包命中第一条
 * 路径；workspace 里的默认 bundle 靠 Node 向上查找命中第二条。
 *
 * @param dir - profile 目录。
 * @param name - bundle 包名。
 * @returns 解析到入口与包清单时为 true。
 */
async function bundleResolvable(dir: string, name: string): Promise<boolean> {
  let entryUrl: string
  try {
    entryUrl = pathToFileURL(createRequire(join(dir, 'package.json')).resolve(name)).href
  } catch {
    return false
  }
  const manifest = await locateBundleManifest(name, { baseDir: dir, entryUrl })
  return manifest !== undefined
}

/**
 * 删掉卸载后留下的空 scope 目录（`node_modules/@scope`）。
 *
 * npm 卸掉 `@scope/name` 后不清理空的 scope 目录；它不是包，但会让
 * `node_modules` 里留下一个指向已卸载包的目录名。
 *
 * @param dir - profile 目录。
 * @param name - 刚卸载的包名。
 */
async function removeEmptyScopeDirectory(dir: string, name: string): Promise<void> {
  if (!name.startsWith('@')) return
  const slash = name.indexOf('/')
  if (slash < 0) return
  const scopeDir = join(dir, 'node_modules', name.slice(0, slash))
  try {
    if ((await readdir(scopeDir)).length === 0) await rmdir(scopeDir)
  } catch {
    // 目录不存在或读不了：没有可清理的东西。
  }
}

/**
 * 从 package-lock.json 里删掉一个已卸载包的残留条目。
 *
 * `npm uninstall` 会清掉根 `dependencies` 与已安装树，但本地路径（`file:`）的
 * 依赖会在 lock 的 `packages` 里留一条 `extraneous: true`，指向源目录的相对
 * 路径；不清掉的话下一次 sync/install 会把它当作“锁里有、清单里没有”的残渣。
 * 只删与该包名匹配的条目：根依赖字段、`node_modules/<name>` 键、以及
 * `name` 相同且标了 `extraneous` 的键（本地路径条目就长这样）。
 *
 * @param dir - profile 目录。
 * @param name - 刚卸载的包名。
 */
async function pruneLockfileEntries(dir: string, name: string): Promise<void> {
  const file = join(dir, 'package-lock.json')
  const value = await readJsonIfExists(file).catch(() => undefined)
  if (!isRecord(value)) return
  let changed = false
  const root = isRecord(value.packages) ? value.packages[''] : undefined
  if (isRecord(root)) {
    for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
      const entries = root[field]
      if (isRecord(entries) && entries[name] !== undefined) {
        delete entries[name]
        changed = true
      }
    }
  }
  if (isRecord(value.packages)) {
    for (const [key, entry] of Object.entries(value.packages)) {
      const installedAt = key === `node_modules/${name}` || key.endsWith(`/node_modules/${name}`)
      const extraneous = isRecord(entry) && entry.extraneous === true && entry.name === name
      if (!installedAt && !extraneous) continue
      delete value.packages[key]
      changed = true
    }
  }
  // lockfileVersion 1/2 的顶层 dependencies 也要清；v3 里它通常不存在。
  if (isRecord(value.dependencies) && value.dependencies[name] !== undefined) {
    delete value.dependencies[name]
    changed = true
  }
  if (!changed) return
  await writeFile(file, JSON.stringify(value, null, 2) + '\n', 'utf8')
}

/**
 * 清掉一次卸载后在目录里留下的残渣。
 * @param dir - profile 目录。
 * @param name - 刚卸载的包名。
 */
async function cleanupAfterRemove(dir: string, name: string): Promise<void> {
  await removeEmptyScopeDirectory(dir, name)
  await pruneLockfileEntries(dir, name)
}

/**
 * 按 profile 的 `package.json` 恢复 bundle 包，并逐个校验能否从 profile 目录解析。
 *
 * 用于 node_modules 丢失、换机器或刚拉下 profile 目录之后：确保 profile 目录与
 * `package.json` 存在 → 在该目录执行 `<pm> install --no-audit --no-fund
 * --ignore-scripts`（没有 spec，重装清单里声明的依赖）→ 按 `profile.json` 的
 * `bundles` 顺序逐个解析。解析不到的只记 warning：默认 bundle 靠宿主提供，
 * 提示“这个 profile 现在起不来”比抛错有用，也不把警告当失败。
 *
 * @param home - harness home；profile 目录是 `<home>/profiles/<name>/`。
 * @param name - profile 名；缺省 `default`。
 * @param options - 包管理器。
 * @returns 解析到的 bundle 名与解析不到的 warning。
 * @throws profile 名非法、profile.json 非法、包管理器失败时。
 */
export async function syncProfile(
  home: string,
  name: string = DEFAULT_PROFILE_NAME,
  options: SyncProfileOptions = {},
): Promise<SyncProfileResult> {
  assertProfileName(name)
  const packageManager = options.packageManager ?? 'npm'
  const dir = profileDirectory(home, name)
  await ensureProfilePackage(dir, name)
  runPackageManager(packageManager, ['install', '--no-audit', '--no-fund', '--ignore-scripts'], dir)

  const file = join(dir, 'profile.json')
  const manifest = await readManifestFile(file)
  const bundles = manifest === undefined ? DEFAULT_BUNDLE_NAMES : manifestBundles(manifest, file)
  const installed: string[] = []
  const warnings: string[] = []
  for (const bundle of bundles) {
    if (await bundleResolvable(dir, bundle)) installed.push(bundle)
    else warnings.push(`bundle "${bundle}" cannot be resolved from ${dir}; install it in this profile or declare it in its package.json`)
  }
  return { installed: Object.freeze(installed), warnings: Object.freeze(warnings) }
}
