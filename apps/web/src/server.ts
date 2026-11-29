/**
 * 最小 Web host：HTTP 提供单页聊天与 `/api/*`，SSE 推送增量。
 *
 * 本机单用户：可选 Bearer token；`SessionHost` 在已打开的会话间切换，但同一
 * 时刻只处理一条消息，并发 POST 返回 409。
 * 流式事件复用 loop/delta 与 record/append，不新增核心概念。
 *
 * @module @new-harness/web/server
 */

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { watch } from 'node:fs'
import type { FSWatcher } from 'node:fs'
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_ROUTE, createHarness } from '@new-harness/base'
import { readDefaultChildPreset, writeDefaultChildPreset } from '@new-harness/subagent-local'
import type { Harness, HarnessOptions } from '@new-harness/base'
import { resolveHarnessHome } from '@new-harness/home-paths'
import { DEFAULT_PROFILE_NAME, loadBundles, loadProfile, profileDataHome, resolveComposeRows, rowsToOptions, watchProfile } from '@new-harness/profile'
import type { ProfileOptions, ProfileRoute, ResolvedProfile } from '@new-harness/profile'
import { createApprovalBroker, createHarnessApi } from '@new-harness/host-api'
import type { FilePayload, TreePayload } from '@new-harness/host-api'
import { createTokenAuth, tokenFromUrl } from '@new-harness/auth'
import { SessionHost } from '@new-harness/host-sessions'
import { projectTurns } from '@new-harness/session-projection'
import { listSessions } from '@new-harness/session-persistence-jsonl'
import { deletePreset, loadPresets, readPresetFile, writePreset } from '@new-harness/preset'

/**
 * `startWebHost()` 的选项。
 *
 * 不含 `HarnessOptions.profile`：Web 入口的 `profile` 是 profile 名（`--profile`），
 * 服务端自己 `loadProfile()` 后把解析结果传给 `createHarness`。
 */
export interface WebHostOptions extends Omit<HarnessOptions, 'profile'> {
  /** 监听端口；默认 4173，0 表示随机端口。 */
  readonly port?: number
  /** 监听地址；默认 127.0.0.1。 */
  readonly host?: string
  /** 没有交互审批时允许 shell 命令；默认拒绝。 */
  readonly yes?: boolean
  /** Bearer token；缺省读 `HARNESS_WEB_TOKEN`。 */
  readonly token?: string
  /** 能力 profile 名；缺省 `default`。 */
  readonly profile?: string
  /**
   * base harness home（`profiles/` 的容器），缺省按 `HARNESS_HOME` 或 `<cwd>/.harness`。
   *
   * `default` profile 的运行时数据（sessions/settings/presets/插件）直接落在这里；
   * 其它 profile 落在 `<home>/profiles/<name>`，`profile.json` 也在同一目录。
   */
  readonly home?: string
  /**
   * 前端产物的测试覆盖点。
   *
   * 字符串表示改用这个目录当产物；`false` 表示强制走内联页面。生产入口不传，
   * 缺省用仓库里的 `apps/client/dist`。测试用它稳定覆盖两条 surface，不依赖
   * `dist/` 是否构建过。
   */
  readonly dist?: string | false
}

/** 一个运行中的 Web host。 */
export interface WebHost {
  /** 根地址。 */
  readonly url: string
  /** 当前会话 id。 */
  readonly sessionId: string
  /** 停止 HTTP 服务并释放 harness。 */
  close(): Promise<void>
}

/** 单页聊天界面；客户端产物独立于服务端代码。 */
const PAGE = await readFile(new URL('./client.html', import.meta.url), 'utf8')
const CLIENT_JS = await readFile(new URL('./client.js', import.meta.url), 'utf8')
const CLIENT_CSS = await readFile(new URL('./client.css', import.meta.url), 'utf8')

/** 新前端构建产物目录；缺失时回落到内联页面。 */
const DIST_DIR = new URL('../../client/dist/', import.meta.url)

/** 仓库根目录；读宿主 release 版本与跑 git 用。 */
const REPO_ROOT_URL = new URL('../../../', import.meta.url)

/** 仓库根 package.json 的位置；装进安装包时不存在。 */
const REPO_PACKAGE_URL = new URL('package.json', REPO_ROOT_URL)

/**
 * 读取宿主 release 版本：仓库根 package.json 的 `version`。
 * @returns 版本号；根 package.json 缺失或格式不对时为 '0.0.0'。
 */
async function readReleaseVersion(): Promise<string> {
  try {
    const value: unknown = JSON.parse(await readFile(REPO_PACKAGE_URL, 'utf8'))
    if (isRecord(value) && typeof value.version === 'string' && value.version !== '') return value.version
  } catch {
    // 装进安装包后没有仓库根，回落到缺省版本。
  }
  return '0.0.0'
}

/**
 * 读取宿主 release 提交：在仓库根跑一次 `git rev-parse HEAD`。
 * @returns 40 位 commit；无 git、非仓库或命令失败时为 null。
 */
function readReleaseCommit(): string | null {
  try {
    const output = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: fileURLToPath(REPO_ROOT_URL),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    const commit = output.trim()
    return commit === '' ? null : commit
  } catch {
    return null
  }
}

/** 宿主 release 身份；进程启动时读一次，之后不变。 */
const RELEASE: UiRelease = { version: await readReleaseVersion(), commit: readReleaseCommit() }

/** 目录列表最多返回的条目数；超出时置 `truncated`。 */
const MAX_TREE_ENTRIES = 2000

/** 可读取的文本文件上限：1 MiB。 */
const MAX_FILE_BYTES = 1024 * 1024

/** UI 插件包目录，位于 harness home 下。 */
const UI_PLUGINS_DIRNAME = 'ui-plugins'

/** `/ui-plugins/` 的路径前缀。 */
const UI_PLUGINS_PREFIX = '/ui-plugins/'

/** 启动图端点：宿主合成好的插件加载清单。 */
const UI_PLUGINS_BOOT = `${UI_PLUGINS_PREFIX}boot.json`

/** 启动图 revision 的变更推送端点（SSE）。 */
const UI_PLUGINS_EVENTS = `${UI_PLUGINS_PREFIX}events`

/** 允许直服的插件文件扩展名；其余一律 404。 */
const UI_PLUGIN_EXTENSIONS: ReadonlySet<string> = new Set(['.js', '.mjs', '.css', '.json', '.map'])

/** 插件文件按扩展名的 content-type。 */
const UI_PLUGIN_CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
}

/** 插件行允许的挂载点。 */
const UI_PLUGIN_SLOTS: ReadonlySet<string> = new Set(['stage', 'overlay', 'inspector'])

/** 文件事件到 revision 重算之间的去抖窗口。 */
const UI_WATCH_DEBOUNCE_MS = 200

/** 监听不可用时的轮询间隔；插件目录缺失时从这里起步。 */
const UI_WATCH_POLL_MS = 1000

/** 静态文件按扩展名的 content-type。 */
const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
}

/**
 * 找到新前端产物目录与入口。
 * @param source - 产物目录；`false` 表示强制走内联页面。
 * @returns 真实目录与入口 HTML；产物缺失或禁用时为 undefined。
 */
async function findDist(source: string | URL | false): Promise<{ dir: string; index: string } | undefined> {
  if (source === false) return undefined
  try {
    const dir = await realpath(source)
    return { dir, index: await readFile(join(dir, 'index.html'), 'utf8') }
  } catch {
    return undefined
  }
}

/**
 * 把相对 cwd 的路径解析成真实绝对路径，并拒绝逃逸到 cwd 之外。
 * @param cwd - 工作目录。
 * @param path - 请求里的相对路径；`''` 表示 cwd 本身。
 * @returns 真实绝对路径。
 */
async function resolveInside(cwd: string, path: string): Promise<string> {
  const root = await realpath(cwd)
  const target = await realpath(resolve(root, path))
  const rel = relative(root, target)
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`path escapes cwd: ${path}`)
  }
  return target
}

/**
 * 列出一层目录；条目超过上限时截断。
 * @param cwd - 工作目录。
 * @param path - 相对路径。
 * @returns 条目与截断标记。
 */
async function listDirectory(cwd: string, path: string): Promise<TreePayload> {
  const directory = await resolveInside(cwd, path)
  const info = await stat(directory)
  if (!info.isDirectory()) throw new Error(`not a directory: ${path}`)
  const dirents = (await readdir(directory, { withFileTypes: true }))
    .sort((left, right) => left.name.localeCompare(right.name))
  const base = path.replace(/\\/g, '/').replace(/\/+$/, '')
  const prefix = base === '' || base === '.' ? '' : `${base}/`
  return {
    entries: dirents.slice(0, MAX_TREE_ENTRIES).map((entry) => ({
      name: entry.name,
      path: `${prefix}${entry.name}`,
      directory: entry.isDirectory(),
      link: entry.isSymbolicLink(),
    })),
    truncated: dirents.length > MAX_TREE_ENTRIES,
  }
}

/**
 * 读取 cwd 内的一个文本文件。
 * @param cwd - 工作目录。
 * @param path - 相对路径。
 * @returns 文件文本。
 */
async function readTextFile(cwd: string, path: string): Promise<FilePayload> {
  const file = await resolveInside(cwd, path)
  const info = await stat(file)
  if (!info.isFile()) throw new Error(`not a regular file: ${path}`)
  if (info.size > MAX_FILE_BYTES) throw new Error(`file too large: ${path}`)
  return { text: await readFile(file, 'utf8') }
}

/**
 * 服务产物目录里的一个静态文件。
 * @param root - 产物目录的真实绝对路径。
 * @param pathname - 已解码的请求路径。
 * @param response - 响应。
 * @returns 是否已写出响应。
 */
async function serveStatic(root: string, pathname: string, response: ServerResponse): Promise<boolean> {
  try {
    const target = await realpath(resolve(root, `.${pathname}`))
    const rel = relative(root, target)
    // 入口页在这里不直接放行，交给带鉴权的页面分支。
    if (rel === 'index.html' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false
    const info = await stat(target)
    if (!info.isFile()) return false
    const body = await readFile(target)
    response.writeHead(200, {
      'content-type': CONTENT_TYPES[extname(target).toLowerCase()] ?? 'application/octet-stream',
      'content-length': body.byteLength,
      'cache-control': 'no-cache',
    })
    response.end(body)
    return true
  } catch {
    return false
  }
}

/** 插件在 `newHarness.client.rows` 里声明的一行。 */
interface UiPluginRow {
  /** slot 内唯一的行标识；与客户端内建行同 id 时覆盖它。 */
  readonly id: string
  /** 行所属挂载点。 */
  readonly slot: 'stage' | 'overlay' | 'inspector'
  /** 人类可读的名字，只用于说明与调试。 */
  readonly title?: string
  /** 同 slot 内的排序值，缺省为 0。 */
  readonly order?: number
}

/** 宿主 release 身份：部署版本与提交，供前端区分产物来源。 */
interface UiRelease {
  /** 仓库根 package.json 的 version；缺失时为 '0.0.0'。 */
  readonly version: string
  /** 当前提交；不是 git 仓库或 git 不可用时为 null。 */
  readonly commit: string | null
}

/** 一个通过清单校验的插件包。 */
interface UiPluginManifest {
  /** 插件 id，取自 package.json 的 `name`。 */
  readonly id: string
  /** 插件目录名，用于拼静态入口地址。 */
  readonly dir: string
  /** 依赖的插件 id，必须排在它之前进入启动图。 */
  readonly inject: readonly string[]
  /** 已净化的行声明。 */
  readonly rows: readonly UiPluginRow[]
  /** 原始 `newHarness.client` 清单；参与制品版本计算。 */
  readonly client: Readonly<Record<string, unknown>>
  /** 外部模块声明，原样透传，宿主不校验。 */
  readonly external: readonly unknown[]
  /** 清单声明的样式文件（相对插件目录），浏览器按条目注入。 */
  readonly styles: readonly string[]
  /** 该插件制品版本：清单 + client.js + styles 内容。 */
  readonly rev: string
}

/** 启动图里的一条：浏览器照此加载入口并把它声明的行挂上去。 */
interface UiBootEntry {
  readonly id: string
  readonly url: string
  readonly inject: readonly string[]
  readonly rows: readonly UiPluginRow[]
  /** 该插件制品版本；只随该插件自己的文件变。 */
  readonly rev: string
  /** 清单声明的外部模块，原样透传。 */
  readonly external: readonly unknown[]
  /** 清单声明的样式文件（相对插件目录）。 */
  readonly styles: readonly string[]
}

/** `/ui-plugins/boot.json` 的响应体。 */
interface UiBootGraph {
  /** 宿主 release 身份。 */
  readonly release: UiRelease
  /** 清单 + config + 条目顺序 + 各 entry.rev 的稳定摘要。 */
  readonly revision: string
  /** 按依赖拓扑排序后的插件，依赖在前。 */
  readonly entries: readonly UiBootEntry[]
  /** 被跳过或丢弃的原因，不影响其余条目。 */
  readonly warnings: readonly string[]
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
 * 按 code unit 比较字符串，用于给插件与条目排序；不随 locale 变化。
 * @param left - 左侧字符串。
 * @param right - 右侧字符串。
 * @returns 负数、0 或正数。
 */
function compareText(left: string, right: string): number {
  if (left === right) return 0
  return left < right ? -1 : 1
}

/**
 * 稳定序列化：对象键递归排序、数组保持原顺序，用于 revision 摘要。
 * @param value - 已是 JSON 可表示形状的值。
 * @returns 序列化后的字符串。
 */
function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`
  if (isRecord(value)) {
    const keys = Object.keys(value).sort(compareText)
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

/**
 * 校验插件声明的一行；非法行整条丢弃。
 *
 * `id` 必须是非空字符串，`slot` 必须是已知挂载点；可选的 `title` 只接受字符串、
 * `order` 只接受有限数字，形状不对同样视为非法。
 *
 * @param value - `newHarness.client.rows` 里的一项。
 * @returns 净化后的行；非法时为 undefined。
 */
function normalizeUiRow(value: unknown): UiPluginRow | undefined {
  if (!isRecord(value)) return undefined
  const id = value.id
  const slot = value.slot
  if (typeof id !== 'string' || id === '') return undefined
  if (typeof slot !== 'string' || !UI_PLUGIN_SLOTS.has(slot)) return undefined
  const row: { -readonly [K in keyof UiPluginRow]: UiPluginRow[K] } = {
    id,
    slot: slot as UiPluginRow['slot'],
  }
  if (value.title !== undefined) {
    if (typeof value.title !== 'string') return undefined
    row.title = value.title
  }
  if (value.order !== undefined) {
    if (typeof value.order !== 'number' || !Number.isFinite(value.order)) return undefined
    row.order = value.order
  }
  return row
}

/**
 * 计算一个插件的制品版本：`newHarness.client` 清单、client.js 内容与声明的
 * 样式文件内容一起稳定序列化后取 sha1。只随该插件自己的文件变化。
 *
 * @param client - package.json 里的 `newHarness.client` 清单。
 * @param clientText - client.js 的文本。
 * @param dir - 插件目录的绝对路径。
 * @returns 40 位十六进制 rev。
 */
async function computeUiPluginRev(
  client: Readonly<Record<string, unknown>>,
  clientText: string,
  dir: string,
): Promise<string> {
  const styles: Array<{ path: string; content: string | null }> = []
  if (Array.isArray(client.styles)) {
    for (const style of client.styles) {
      if (typeof style !== 'string' || style === '') continue
      const target = resolve(dir, style)
      const rel = relative(dir, target)
      // 样式文件必须落在插件目录内；逃逸或读不到时只把路径计入摘要。
      const inside = rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
      const content = inside ? await readFile(target, 'utf8').catch(() => null) : null
      styles.push({ path: style, content })
    }
  }
  const payload = { client, clientJs: clientText, styles }
  return createHash('sha1').update(stableStringify(payload), 'utf8').digest('hex')
}

/**
 * 读取插件根目录下每个插件目录的清单，逐项校验。
 *
 * 目录不是插件包（缺 package.json/client.js、`newHarness.client` 不全、platform
 * 不是 web）时静默跳过；非法行丢弃并记 warning。返回按 id 排序的清单，保证
 * 同一份目录内容每次得到同一顺序。
 *
 * @param root - 插件根目录的绝对路径。
 * @returns 通过校验的插件与行级警告；目录缺失时为空。
 */
async function readUiPluginManifests(root: string): Promise<{ plugins: UiPluginManifest[]; warnings: string[] }> {
  const warnings: string[] = []
  const dirents = await readdir(root, { withFileTypes: true }).catch(() => undefined)
  if (dirents === undefined) return { plugins: [], warnings }
  const plugins: UiPluginManifest[] = []
  const seen = new Set<string>()
  const dirs = dirents
    .filter((entry) => entry.isDirectory())
    .sort((left, right) => compareText(left.name, right.name))
  for (const dirent of dirs) {
    const dir = join(root, dirent.name)
    const packageText = await readFile(join(dir, 'package.json'), 'utf8').catch(() => undefined)
    if (packageText === undefined) continue
    const clientPath = join(dir, 'client.js')
    const clientInfo = await lstat(clientPath).catch(() => undefined)
    if (clientInfo === undefined || !clientInfo.isFile()) continue
    const clientText = await readFile(clientPath, 'utf8').catch(() => undefined)
    if (clientText === undefined) continue
    let manifest: unknown
    try {
      manifest = JSON.parse(packageText)
    } catch {
      continue
    }
    if (!isRecord(manifest)) continue
    const id = manifest.name
    if (typeof id !== 'string' || id === '') continue
    const newHarness = isRecord(manifest.newHarness) ? manifest.newHarness : undefined
    const client = newHarness === undefined ? undefined : newHarness.client
    if (!isRecord(client) || client.platform !== 'web') continue
    const inject: string[] = []
    if (client.inject !== undefined) {
      if (!Array.isArray(client.inject)) continue
      let valid = true
      for (const dep of client.inject) {
        if (typeof dep !== 'string' || dep === '') {
          valid = false
          break
        }
        inject.push(dep)
      }
      if (!valid) continue
    }
    const rows: UiPluginRow[] = []
    if (client.rows !== undefined && !Array.isArray(client.rows)) {
      warnings.push(`${id}：rows 不是数组，已忽略`)
    } else if (Array.isArray(client.rows)) {
      for (const [index, item] of client.rows.entries()) {
        const row = normalizeUiRow(item)
        if (row === undefined) {
          warnings.push(`${id}：第 ${index + 1} 行非法，已丢弃`)
          continue
        }
        rows.push(row)
      }
    }
    // external 原样透传；宿主只确认它是数组，内容交给客户端校验。
    const external: readonly unknown[] = Array.isArray(client.external) ? [...client.external] : []
    // styles 只收非空字符串，顺序保持清单顺序。
    const styles: string[] = []
    if (Array.isArray(client.styles)) {
      for (const style of client.styles) {
        if (typeof style === 'string' && style !== '') styles.push(style)
      }
    }
    const rev = await computeUiPluginRev(client, clientText, dir)
    if (seen.has(id)) {
      warnings.push(`${id}：插件 id 重复，已跳过 ${dirent.name}`)
      continue
    }
    seen.add(id)
    plugins.push({ id, dir: dirent.name, inject, rows, client, external, styles, rev })
  }
  plugins.sort((left, right) => compareText(left.id, right.id))
  return { plugins, warnings }
}

/**
 * 读取插件根目录下的可选 config.json，取 `disabled` 列表。
 * 文件缺失、坏 JSON 或形状不对时当作“没有禁用”，不阻塞启动图。
 * @param root - 插件根目录的绝对路径。
 * @returns 被禁用的插件 id。
 */
async function readUiPluginDisabled(root: string): Promise<string[]> {
  const text = await readFile(join(root, 'config.json'), 'utf8').catch(() => undefined)
  if (text === undefined) return []
  let config: unknown
  try {
    config = JSON.parse(text)
  } catch {
    return []
  }
  if (!isRecord(config)) return []
  if (!Array.isArray(config.disabled)) return []
  return config.disabled.filter((id): id is string => typeof id === 'string' && id !== '')
}

/**
 * 计算清单摘要：插件清单（含未进图的）、config 禁用列表、条目顺序与各
 * entry.rev 一起稳定序列化后取 sha1。同一内容多次计算必同值，任一项内容
 * 变化必变。
 * @param plugins - 当前读到的全部合法清单，已按 id 排序。
 * @param disabled - config.json 声明的禁用 id。
 * @param entries - 本次启动图的条目顺序。
 * @returns 40 位十六进制 revision。
 */
function computeUiRevision(
  plugins: readonly UiPluginManifest[],
  disabled: ReadonlySet<string>,
  entries: readonly UiBootEntry[],
): string {
  const payload = {
    plugins: plugins.map((plugin) => ({
      id: plugin.id,
      dir: plugin.dir,
      inject: plugin.inject,
      rows: plugin.rows,
      rev: plugin.rev,
    })),
    disabled: [...disabled].sort(compareText),
    entries: entries.map((entry) => ({ id: entry.id, rev: entry.rev })),
  }
  return createHash('sha1').update(stableStringify(payload), 'utf8').digest('hex')
}

/**
 * 合成启动图：校验后的清单按 `inject` 做拓扑排序，依赖在前；缺失/被禁用/
 * 成环的插件整条剔除并写 warning，不影响其余条目。
 * @param root - 插件根目录的绝对路径。
 * @returns release、revision、按依赖排序的条目与警告。
 */
async function buildUiBootGraph(root: string): Promise<UiBootGraph> {
  const { plugins, warnings } = await readUiPluginManifests(root)
  const disabled = new Set(await readUiPluginDisabled(root))
  const byId = new Map(plugins.map((plugin) => [plugin.id, plugin]))
  const entries: UiBootEntry[] = []
  const state = new Map<string, 'visiting' | 'done' | 'failed'>()

  /**
   * 把插件标记为未进入启动图并记一条警告。
   * @param id - 插件 id。
   * @param reason - 不进图的原因。
   */
  const exclude = (id: string, reason: string): void => {
    if (state.get(id) === 'failed') return
    state.set(id, 'failed')
    warnings.push(`${id}：${reason}`)
  }

  /**
   * 深度优先访问一个插件；返回它是否进入启动图。
   * @param id - 插件 id。
   * @param path - 当前 DFS 路径，用于识别环。
   * @returns 进入启动图为 true。
   */
  const visit = (id: string, path: string[]): boolean => {
    const status = state.get(id)
    if (status === 'done') return true
    if (status === 'failed') return false
    if (status === 'visiting') {
      // 环：把路径上从 id 起的插件一起剔除，环外的依赖者随后按“依赖未进图”处理。
      const start = path.indexOf(id)
      for (const member of path.slice(start)) exclude(member, '依赖成环')
      return false
    }
    const manifest = byId.get(id)
    if (manifest === undefined) return false
    state.set(id, 'visiting')
    path.push(id)
    let reason: string | undefined
    for (const dep of manifest.inject) {
      if (!byId.has(dep)) {
        reason = `依赖 ${dep} 不存在`
        break
      }
      if (disabled.has(dep)) {
        reason = `依赖 ${dep} 已被禁用`
        break
      }
      if (!visit(dep, path)) {
        reason = `依赖 ${dep} 未进入启动图`
        break
      }
    }
    path.pop()
    if (reason !== undefined) {
      exclude(id, reason)
      return false
    }
    state.set(id, 'done')
    entries.push({
      id,
      url: `${UI_PLUGINS_PREFIX}${encodeURIComponent(manifest.dir)}/client.js`,
      inject: [...manifest.inject],
      rows: [...manifest.rows],
      rev: manifest.rev,
      external: [...manifest.external],
      styles: [...manifest.styles],
    })
    return true
  }

  for (const plugin of plugins) {
    // 被 config 禁用的插件是宿主的有意选择，不算异常：静默剔除。
    if (disabled.has(plugin.id)) {
      state.set(plugin.id, 'failed')
      continue
    }
    visit(plugin.id, [])
  }
  return { release: RELEASE, revision: computeUiRevision(plugins, disabled, entries), entries, warnings }
}

/**
 * 服务 `/ui-plugins/<dir>/<file>`：只放行插件目录下一层的普通文件。
 * 目录、符号链接、`..`/绝对路径逃逸与非白名单扩展名都拒绝。
 * @param root - 插件根目录的绝对路径。
 * @param pathname - 已解码的请求路径。
 * @param response - 响应。
 * @returns 是否已写出响应。
 */
async function serveUiPluginFile(root: string, pathname: string, response: ServerResponse): Promise<boolean> {
  if (!pathname.startsWith(UI_PLUGINS_PREFIX)) return false
  const segments = pathname.slice(UI_PLUGINS_PREFIX.length).split('/')
  if (segments.length !== 2) return false
  const [dirname, filename] = segments
  if (dirname === undefined || filename === undefined) return false
  for (const segment of [dirname, filename]) {
    if (segment === '' || segment === '.' || segment === '..') return false
    if (segment.includes('\\') || segment.includes(':') || segment.includes('\0')) return false
  }
  const extension = extname(filename).toLowerCase()
  if (!UI_PLUGIN_EXTENSIONS.has(extension)) return false
  try {
    const target = resolve(root, dirname, filename)
    const rel = relative(root, target)
    if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false
    // lstat 不跟随符号链接：目录与符号链接一律不服务，插件只能直服自己的普通文件。
    const info = await lstat(target)
    if (!info.isFile()) return false
    const body = await readFile(target)
    response.writeHead(200, {
      'content-type': UI_PLUGIN_CONTENT_TYPES[extension] ?? 'application/octet-stream',
      'content-length': body.byteLength,
      // 制品靠 revision / ?rev= 区分，CDN 与浏览器都不要再缓存。
      'cache-control': 'no-store',
    })
    response.end(body)
    return true
  } catch {
    return false
  }
}

/** UI 插件变更推送：SSE 连接集合 + 目录监听 + revision 去抖。 */
interface UiPluginEvents {
  /**
   * 挂上一个 SSE 连接；首个连接会开启目录监听并在 revision 变化时推送。
   * @param request - 请求。
   * @param response - 响应。
   */
  subscribe(request: IncomingMessage, response: ServerResponse): void
  /** 结束所有连接与监听。 */
  close(): void
}

/**
 * 创建 UI 插件变更推送器：监听插件根目录，去抖后重算 revision，变化时向
 * 所有连接推 `data: {"revision":"<新>"}`；文件监听不可用时降级为轮询。
 * @param root - 插件根目录的绝对路径。
 * @returns 订阅与关闭入口。
 */
function createUiPluginEvents(root: string): UiPluginEvents {
  const clients = new Set<ServerResponse>()
  let watcher: FSWatcher | undefined
  let pollTimer: NodeJS.Timeout | undefined
  let debounceTimer: NodeJS.Timeout | undefined
  let lastRevision: string | undefined
  let refreshing = false
  let dirty = false
  let closed = false

  /**
   * 把一次 revision 变化写给所有连接。
   * @param revision - 新的 revision。
   */
  const broadcast = (revision: string): void => {
    const frame = Buffer.from(`data: ${JSON.stringify({ revision })}\n\n`, 'utf8')
    for (const client of clients) {
      if (client.writableEnded || client.destroyed) continue
      try {
        client.write(frame)
      } catch {
        clients.delete(client)
      }
    }
  }

  /** 停掉监听与轮询；连接全部断开或宿主关闭时调用。 */
  const stopWatching = (): void => {
    if (watcher !== undefined) {
      watcher.close()
      watcher = undefined
    }
    if (pollTimer !== undefined) {
      clearInterval(pollTimer)
      pollTimer = undefined
    }
    if (debounceTimer !== undefined) {
      clearTimeout(debounceTimer)
      debounceTimer = undefined
    }
  }

  /** 监听不可用时开始轮询 revision。 */
  const startPolling = (): void => {
    if (closed || clients.size === 0 || pollTimer !== undefined) return
    pollTimer = setInterval(() => {
      void refresh()
    }, UI_WATCH_POLL_MS)
  }

  /** 文件事件去抖；一次写入的多个事件只触发一次重算。 */
  const schedule = (): void => {
    if (closed) return
    if (debounceTimer !== undefined) clearTimeout(debounceTimer)
    debounceTimer = setTimeout(() => {
      debounceTimer = undefined
      void refresh()
    }, UI_WATCH_DEBOUNCE_MS)
  }

  /** 尝试监听插件目录；目录缺失时先轮询，等它出现后再切回监听。 */
  const ensureWatching = (): void => {
    // 连接已全部断开时不再重开监听：in-flight 的 refresh 可能在清理之后完成。
    if (closed || clients.size === 0 || watcher !== undefined) return
    try {
      watcher = watch(root, { recursive: true })
      watcher.on('change', schedule)
      watcher.on('error', () => {
        stopWatching()
        startPolling()
      })
      if (pollTimer !== undefined) {
        clearInterval(pollTimer)
        pollTimer = undefined
      }
    } catch {
      startPolling()
    }
  }

  /** 重读启动图；只有 revision 变化才推送，首个读到的 revision 只记录。 */
  const refresh = async (): Promise<void> => {
    if (closed) return
    if (refreshing) {
      dirty = true
      return
    }
    refreshing = true
    try {
      do {
        dirty = false
        const graph = await buildUiBootGraph(root)
        if (lastRevision === undefined) lastRevision = graph.revision
        else if (graph.revision !== lastRevision) {
          lastRevision = graph.revision
          broadcast(lastRevision)
        }
      } while (dirty && !closed)
    } catch {
      // 读取失败时保留上一次图，等下一次文件事件再试。
    } finally {
      refreshing = false
      ensureWatching()
    }
  }

  const subscribe = (request: IncomingMessage, response: ServerResponse): void => {
    if (closed) {
      response.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' })
      response.end('closed\n')
      return
    }
    response.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    response.write(': connected\n\n')
    clients.add(response)
    let released = false
    const release = (): void => {
      if (released) return
      released = true
      clients.delete(response)
      if (clients.size === 0) stopWatching()
    }
    request.on('close', release)
    response.on('close', release)
    response.on('error', release)
    void refresh()
    ensureWatching()
  }

  const close = (): void => {
    if (closed) return
    closed = true
    stopWatching()
    for (const client of clients) client.end()
    clients.clear()
  }

  return { subscribe, close }
}

/**
 * 去掉值为 undefined 的键。
 *
 * profile 是底；宿主选项里显式出现（非 undefined）的字段才覆盖它。直接展开带
 * `undefined` 的对象会把 profile 的值盖成缺省。
 *
 * @param options - 宿主传入的 harness 选项。
 * @returns 只含已定义键的副本。
 */
function definedHarnessOptions(options: HarnessOptions): HarnessOptions {
  const defined: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(options)) {
    if (value !== undefined) defined[key] = value
  }
  return defined as unknown as HarnessOptions
}

/**
 * 解析一个会话实际使用的路由。
 *
 * 显式 route 一定生效；显式 preset 或会话 preset 在场时 profile 的 route 让位；
 * 取值等于 createHarness 缺省的 profile route 不传下去，否则会盖掉 resumed
 * 会话里记录的 preset 模型。
 *
 * @param explicitRoute - 宿主显式给出的 route。
 * @param presetName - 最终 preset 名。
 * @param profileRoute - profile 的 route 行。
 * @returns 要传给 createHarness 的 route；交给缺省时为 undefined。
 */
function routeOptionFor(
  explicitRoute: HarnessOptions['route'],
  presetName: string | undefined,
  profileRoute: ProfileRoute | undefined,
): HarnessOptions['route'] {
  if (explicitRoute !== undefined) return explicitRoute
  if (presetName !== undefined || profileRoute === undefined) return undefined
  if (
    profileRoute.provider === DEFAULT_ROUTE.provider
    && profileRoute.model === DEFAULT_ROUTE.model
  ) {
    return undefined
  }
  return { provider: profileRoute.provider, model: profileRoute.model }
}

/** `/api/profile` 的响应体：当前 profile 的组合结果与监听到的 revision。 */
interface ProfileStatus {
  /** profile 名；清单里写了 `name` 时以清单为准。 */
  readonly name: string
  /** `profile.json` 内容的 sha1；文件不存在（default 无文件）时为空串。 */
  readonly revision: string
  /** profile 目录；`loadProfile()` 总会给出路径。 */
  readonly dir?: string
  /** 要加载的 bundle 包名，保持声明顺序。 */
  readonly bundles: readonly string[]
  /** 组装期的最终行 id，按挂载顺序排列（disabled 已剔除、insert 已生效）。 */
  readonly rows: readonly string[]
  /** 会话行 id，按挂载顺序排列。 */
  readonly sessionRows: readonly string[]
  /** profile 解析 warning 与 compose 覆盖 warning 合在一起。 */
  readonly warnings: readonly string[]
}

/**
 * 读 `profile.json` 的内容摘要。
 * @param file - `profile.json` 的绝对路径。
 * @returns 40 位十六进制 sha1；文件不存在或读不到时为空串。
 */
async function readProfileRevision(file: string): Promise<string> {
  try {
    return createHash('sha1').update(await readFile(file)).digest('hex')
  } catch {
    return ''
  }
}

/**
 * 计算一次 `/api/profile` 快照：解析清单、加载 bundle、按 compose 打补丁。
 *
 * `rows` 是真实挂载结果而不是清单声明的行；`warnings` 把 profile 解析期与
 * compose 覆盖期的提示合成一份，调用方不需要分别取。
 *
 * @param resolved - 已解析的 profile。
 * @param file - `profile.json` 的绝对路径；用来算 revision。
 * @returns 可直接序列化为响应的快照。
 */
async function readProfileStatus(resolved: ResolvedProfile, file: string): Promise<ProfileStatus> {
  const bundles = resolved.dir === undefined
    ? await loadBundles(resolved.bundles)
    : await loadBundles(resolved.bundles, { baseDir: resolved.dir })
  const composed = resolveComposeRows(bundles, resolved.compose)
  return {
    name: resolved.name,
    revision: await readProfileRevision(file),
    ...(resolved.dir === undefined ? {} : { dir: resolved.dir }),
    bundles: [...resolved.bundles],
    rows: composed.rows.map((row) => row.id),
    sessionRows: composed.sessionRows.map((row) => row.id),
    warnings: [...resolved.warnings, ...composed.warnings],
  }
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
 * 启动 Web host：组装 harness、挂载 API、服务单页。
 * @param options - 端口、目录、模型与会话选项。
 * @returns 地址与关闭函数。
 */
export async function startWebHost(options: WebHostOptions = {}): Promise<WebHost> {
  const cwd = options.cwd ?? process.cwd()
  // `--home` 是 base home；运行时数据根按 profile 名映射。
  const baseHome = options.home ?? resolveHarnessHome(process.env, cwd)
  const profileName = options.profile ?? DEFAULT_PROFILE_NAME
  const dataHome = profileDataHome(baseHome, profileName)
  const profileFile = join(baseHome, 'profiles', profileName, 'profile.json')
  // profile 及其派生的能力选项会被热重载替换，所以用 let；闭包在调用时读当前值。
  let resolvedProfile = await loadProfile(baseHome, profileName)
  for (const warning of resolvedProfile.warnings) process.stderr.write(`profile: ${warning}\n`)
  let profileCapabilities: Omit<ProfileOptions, 'route'>
  let profileRoute: ProfileRoute | undefined
  let route: typeof DEFAULT_ROUTE
  /**
   * 用一份解析后的 profile 刷新派生的能力选项与路由。
   * @param next - 要生效的 profile。
   */
  const applyProfile = (next: ResolvedProfile): void => {
    resolvedProfile = next
    const { route: rowRoute, ...capabilities } = rowsToOptions(next.rows)
    profileCapabilities = capabilities
    profileRoute = rowRoute
    route = options.route ?? profileRoute ?? DEFAULT_ROUTE
  }
  applyProfile(resolvedProfile)
  const approvalBroker = createApprovalBroker()
  const {
    sessionId: _sessionId,
    resume: _resume,
    title: _title,
    profile: _profile,
    port: _port,
    host: _host,
    yes: _yes,
    token: _token,
    home: _home,
    dist: _dist,
    ...baseOptions
  } = options
  const build = async (
    target: { sessionId?: string; preset?: string },
    source: HarnessOptions = baseOptions,
  ): Promise<Harness> => {
    let sessionId: string | undefined
    const approve = options.approve
      ?? (options.yes === true
        ? async () => true
        : async (request: { command: string; cwd: string }) => approvalBroker.ask({
          kind: 'command',
          command: request.command,
          cwd: request.cwd,
          ...(sessionId === undefined ? {} : { sessionId }),
        }))
    const { route: explicitRoute, ...overrides } = definedHarnessOptions(source)
    const presetName = target.preset ?? overrides.preset ?? profileCapabilities.preset
    const routeOption = routeOptionFor(explicitRoute, presetName, profileRoute)
    const harness = await createHarness({
      ...profileCapabilities,
      ...overrides,
      cwd,
      home: dataHome,
      approve,
      profile: resolvedProfile,
      ...(routeOption === undefined ? {} : { route: routeOption }),
      ...(target.sessionId === undefined ? {} : { sessionId: target.sessionId }),
      ...(target.preset === undefined ? {} : { preset: target.preset }),
    })
    for (const warning of harness.composeWarnings) process.stderr.write(`profile: ${warning}\n`)
    sessionId = harness.sessionId
    return harness
  }
  const initial: Harness = await build({}, baseOptions)
  let profileStatus: ProfileStatus = await readProfileStatus(resolvedProfile, profileFile)
  let sessionHost = new SessionHost({
    initial,
    create: async (target) => build(target),
  })
  let closing = false
  let reloading = false
  let reloadPending = false

  /**
   * 记一条重载失败：stderr 一行，同时在 `/api/profile` 的 warnings 里留一条。
   *
   * 失败不替换 profile：旧 profile 与旧 harness 都留着，进程继续服务。
   *
   * @param what - 失败阶段标签，也用作去重前缀。
   * @param error - 捕获到的错误。
   */
  const noteReloadFailure = (what: string, error: unknown): void => {
    const message = `${what}: ${describeError(error)}`
    process.stderr.write(`profile: ${message}\n`)
    profileStatus = {
      ...profileStatus,
      warnings: [
        ...profileStatus.warnings.filter((warning) => !warning.startsWith(`${what}:`)),
        message,
      ],
    }
  }

  /**
   * 重读 profile、刷新 `/api/profile` 快照，并用新 profile 重建当前活跃 harness。
   *
   * 步骤与顺序：解析清单（失败即保留旧 profile）→ 重新加载 bundle 算快照 →
   * 用同一 sessionId 建新 harness（失败保留旧 harness 并记 warning）→ 换掉
   * `SessionHost` 再释放上一代。新 harness 建好之前不动旧的那个，重建失败时
   * 服务仍然可用；`SessionHost` 里其它已打开会话会随旧宿主一起释放，切回去时
   * 从磁盘重建。
   *
   * @returns 本次重载完成后 resolve；失败只记 warning，不抛出。
   */
  const reloadOnce = async (): Promise<void> => {
    let next: ResolvedProfile
    try {
      next = await loadProfile(baseHome, profileName)
    } catch (error) {
      noteReloadFailure('profile reload failed', error)
      return
    }
    let nextStatus: ProfileStatus
    try {
      nextStatus = await readProfileStatus(next, profileFile)
    } catch (error) {
      noteReloadFailure('profile reload failed', error)
      return
    }
    applyProfile(next)
    profileStatus = nextStatus
    if (closing) return
    const previous = sessionHost
    const activeId = previous.sessionId
    let rebuilt: Harness
    try {
      rebuilt = await build(activeId === undefined ? {} : { sessionId: activeId })
    } catch (error) {
      noteReloadFailure('harness rebuild failed', error)
      return
    }
    if (closing) {
      await rebuilt.dispose()
      return
    }
    sessionHost = new SessionHost({ initial: rebuilt, create: async (target) => build(target) })
    try {
      await previous.dispose()
    } catch (error) {
      noteReloadFailure('harness dispose failed', error)
    }
  }

  /**
   * 串行执行重载；重载期间再来的事件只记一个待办，结束后补跑一次。
   * @returns 本次重载（含补跑）完成后 resolve。
   */
  const reloadProfile = async (): Promise<void> => {
    if (closing) return
    if (reloading) {
      reloadPending = true
      return
    }
    reloading = true
    try {
      do {
        reloadPending = false
        await reloadOnce()
      } while (reloadPending && !closing)
    } finally {
      reloading = false
    }
  }

  // 只有真的存在 profile.json 才监听；default 没有文件时行为与之前完全一致。
  const profileFileExists = await stat(profileFile).then((info) => info.isFile()).catch(() => false)
  const stopProfileWatch = profileFileExists
    ? watchProfile(join(baseHome, 'profiles', profileName), () => {
      void reloadProfile()
    })
    : undefined
  const auth = createTokenAuth({ ...(options.token === undefined ? {} : { token: options.token }) })
  const authorized = (request: IncomingMessage): boolean => {
    if (auth === undefined) return true
    if (auth.check(request.headers.authorization)) return true
    const query = tokenFromUrl(request.url)
    return query !== undefined && auth.check(`Bearer ${query}`)
  }
  const api = createHarnessApi({
    harness: () => sessionHost.active,
    cwd,
    authorize: authorized,
    listSessions: () => listSessions(dataHome),
    listModes: async () => (await loadPresets(dataHome)).map((preset) => ({
      name: preset.name,
      ...(preset.description === undefined ? {} : { description: preset.description }),
    })),
    switchSession: async (target) => {
      const next = await sessionHost.switch(target)
      return { sessionId: next.sessionId }
    },
    approvalBroker,
    harnessFor: (sessionId) => sessionHost.get(sessionId),
    listSubagents: () => sessionHost.active.ctx.subagents.list().map((activation) => ({
      childId: String(activation.childId),
      parentId: String(activation.parentId),
      name: activation.name,
      depth: activation.depth,
      ...(activation.preset === undefined ? {} : { preset: activation.preset }),
    })),
    stopSubagent: (childId) => sessionHost.active.ctx.subagents.stop(childId),
    childMode: async () => {
      const defaultPreset = await readDefaultChildPreset(dataHome)
      return defaultPreset === undefined ? {} : { defaultPreset }
    },
    setChildMode: (preset) => writeDefaultChildPreset(dataHome, preset),
    readMode: async (name) => {
      try {
        return { name, content: await readPresetFile(dataHome, name) }
      } catch {
        return undefined
      }
    },
    saveMode: async (name, content) => ({ name: (await writePreset(dataHome, name, content)).name }),
    deleteMode: (name) => deletePreset(dataHome, name),
    reloadPlugin: async (name) => await sessionHost.active.ctx.pluginHost.reload(name),
    disablePlugin: async (name) => { await sessionHost.active.ctx.pluginHost.disable(name); return sessionHost.active.ctx.pluginHost.list().find((plugin) => plugin.name === name) },
    enablePlugin: async (name) => await sessionHost.active.ctx.pluginHost.enable(name),
    listPlugins: () => sessionHost.active.ctx.pluginHost.list().map((plugin) => ({
      name: plugin.name,
      ...(plugin.version === undefined ? {} : { version: plugin.version }),
      ...(plugin.status === undefined ? {} : { status: plugin.status }),
      ...(plugin.error === undefined ? {} : { error: plugin.error }),
    })),
    status: () => ({
      schemaVersion: 1,
      sessionId: sessionHost.active.sessionId,
      home: dataHome,
      cwd,
      model: route.model,
      provider: route.provider,
      accepting: true,
      closing: false,
      storageHealthy: true,
    }),
    models: () => {
      const providers = sessionHost.active.ctx.llm.listProviders().map((provider) => ({
        id: provider.id,
        ...(provider.label === undefined ? {} : { label: provider.label }),
        configured: provider.configured,
        ...(provider.error === undefined ? {} : { error: provider.error }),
        models: provider.models.map((model) => ({
          id: model.id,
          ...(model.label === undefined ? {} : { label: model.label }),
          ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
          ...(model.maxOutputTokens === undefined ? {} : { maxOutputTokens: model.maxOutputTokens }),
          ...(model.reasoningEfforts === undefined ? {} : { reasoningEfforts: model.reasoningEfforts }),
          ...(model.inputModalities === undefined ? {} : { inputModalities: model.inputModalities }),
          ...(model.systemPromptUpdate === undefined ? {} : { systemPromptUpdate: model.systemPromptUpdate }),
        })),
      }))
      return {
        schemaVersion: 1,
        default: { model: route.model, provider: route.provider },
        primaryRoutes: [{ name: 'primary', model: route.model, provider: route.provider }],
        providers,
        llmWarnings: sessionHost.active.llmWarnings,
      }
    },
    history: () => projectTurns(sessionHost.active.record.events()),
    tree: (path) => listDirectory(cwd, path),
    file: (path) => readTextFile(cwd, path),
  })

  const dist = await findDist(options.dist ?? DIST_DIR)
  const uiPlugins = join(dataHome, UI_PLUGINS_DIRNAME)
  const uiPluginEvents = createUiPluginEvents(uiPlugins)

  /**
   * 发送客户端页面；页面本身需要鉴权。
   * @param request - 请求。
   * @param response - 响应。
   * @param html - 页面内容。
   */
  const sendPage = (request: IncomingMessage, response: ServerResponse, html: string): void => {
    if (!authorized(request)) {
      response.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' })
      response.end('unauthorized\n')
      return
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    response.end(html)
  }

  const handler = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    try {
      const url = request.url ?? '/'
      // profile 诊断走自己的处理器：它读的是热重载快照，不经过 harness API。
      if (url === '/api/profile' || url.startsWith('/api/profile?')) {
        if (request.method !== 'GET') {
          response.writeHead(405, { 'content-type': 'text/plain; charset=utf-8', allow: 'GET' })
          response.end('method not allowed\n')
          return
        }
        if (!authorized(request)) {
          response.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' })
          response.end('unauthorized\n')
          return
        }
        const body = Buffer.from(JSON.stringify(profileStatus), 'utf8')
        response.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'content-length': body.byteLength,
          'cache-control': 'no-cache',
        })
        response.end(body)
        return
      }
      if (url.startsWith('/api/')) {
        await api.handle(request, response)
        return
      }
      let pathname: string | undefined
      try {
        pathname = decodeURIComponent(new URL(url, 'http://localhost').pathname)
      } catch {
        pathname = undefined
      }
      // UI 插件不依赖前端产物，也不要求 token；必须在 SPA 回落之前应答。
      if (pathname !== undefined && (pathname === '/ui-plugins' || pathname.startsWith(UI_PLUGINS_PREFIX))) {
        if (request.method === 'GET') {
          if (pathname === UI_PLUGINS_BOOT) {
            const graph = await buildUiBootGraph(uiPlugins)
            const body = Buffer.from(JSON.stringify(graph), 'utf8')
            response.writeHead(200, {
              'content-type': 'application/json; charset=utf-8',
              'content-length': body.byteLength,
              'cache-control': 'no-cache',
            })
            response.end(body)
            return
          }
          if (pathname === UI_PLUGINS_EVENTS) {
            uiPluginEvents.subscribe(request, response)
            return
          }
          if (await serveUiPluginFile(uiPlugins, pathname, response)) return
        }
        response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
        response.end('not found')
        return
      }
      if (dist !== undefined) {
        if (pathname === undefined) {
          response.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' })
          response.end('bad request\n')
          return
        }
        if (request.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
          sendPage(request, response, dist.index)
          return
        }
        if (request.method === 'GET' && await serveStatic(dist.dir, pathname, response)) return
        // 其它 GET 路径回落入口页（SPA）。
        if (request.method === 'GET') {
          sendPage(request, response, dist.index)
          return
        }
      } else {
        const isPage = request.method === 'GET' && (url === '/' || url.startsWith('/?') || url === '/index.html')
        if (request.method === 'GET' && url === '/client.js') {
          response.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' })
          response.end(CLIENT_JS)
          return
        }
        if (request.method === 'GET' && url === '/client.css') {
          response.writeHead(200, { 'content-type': 'text/css; charset=utf-8' })
          response.end(CLIENT_CSS)
          return
        }
        if (isPage) {
          sendPage(request, response, PAGE)
          return
        }
      }
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      response.end('not found')
    } catch (error) {
      if (!response.headersSent) {
        response.writeHead(500, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
      } else {
        response.end()
      }
    }
  }

  const server = createServer((request, response) => {
    void handler(request, response)
  })
  const port = options.port ?? 4173
  const host = options.host ?? '127.0.0.1'
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => resolve())
  })
  const address = server.address()
  const actualPort = typeof address === 'object' && address !== null ? address.port : port
  return {
    url: `http://${host}:${actualPort}`,
    sessionId: initial.sessionId,
    close: async (): Promise<void> => {
      // 先停 profile 监听与 SSE 连接，否则 server.close() 会一直等长连接。
      closing = true
      stopProfileWatch?.()
      uiPluginEvents.close()
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      })
      await sessionHost.dispose()
    },
  }
}
