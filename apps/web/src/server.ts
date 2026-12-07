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
import { lstat, readdir, readFile, realpath, stat, unlink } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_ROUTE, assembleHarnessOptions, createHarness } from '@new-harness/base'
import type { Harness, HarnessOptions } from '@new-harness/base'
import { assertOrganizationCapabilities, builtinMode, formatMode, loadModes, modeFile, parseModeText, writeMode } from '@new-harness/mode'
import type { AgentMode } from '@new-harness/mode'
import { resolveHarnessHome } from '@new-harness/home-paths'
import { DEFAULT_PROFILE_NAME, loadBundles, loadProfile, profileDataHome, profileOverrides, resolveComposeRows, watchProfile } from '@new-harness/profile'
import type { ResolvedProfile } from '@new-harness/profile'
import { createApprovalBroker, createHarnessApi, isLoopbackBindHost, isLoopbackHostHeader } from '@new-harness/host-api'
import type { ContextPressurePayload, FilePayload, ModeRouteResult, ModeRouteUi, TreePayload, UsageModelRow, UsagePayload } from '@new-harness/host-api'
import { createTokenAuth, tokenFromUrl } from '@new-harness/auth'
import { SessionHost } from '@new-harness/host-sessions'
import { searchSessions } from '@new-harness/session-query'
import { forkSession, listSessions, readSessionMeta } from '@new-harness/session-persistence-jsonl'
import { readTrace } from '@new-harness/session-trace'
import { loadPricing, samplesFromEvents, summarizeCost } from '@new-harness/llm-pricing'
import { measureContext } from '@new-harness/llm-token-meter'
import { assistantMessage, systemMessage, userMessage } from '@new-harness/llm'
import type { RecordEvent } from '@new-harness/record'

/**
 * `startWebHost()` 的选项。
 *
 * 不含 `HarnessOptions.profile`：Web 入口的 `profile` 是 profile 名（`--profile`），
 * 服务端自己 `loadProfile()` 后把解析结果传给 `createHarness`。
 */
export interface WebHostOptions extends Omit<HarnessOptions, 'profile'> {
  /** 监听端口；默认 4173，0 表示随机端口。 */
  readonly port?: number
  /**
   * 监听地址；默认 `127.0.0.1`。
   *
   * loopback 绑定时只接受 loopback 的 `Host`（挡 DNS rebinding）；绑定非
   * loopback 地址必须同时给 `token`，否则启动即报错。
   */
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
   * `default` profile 的运行时数据（sessions/settings/插件）直接落在这里；
   * 其它 profile 落在 `<home>/profiles/<name>`，`profile.json` 也在同一目录。
   */
  readonly home?: string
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

/** 前端构建产物目录；缺失时启动报错，不再回落到旧内联页。 */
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
 * 找到前端产物目录与入口。
 * @param source - 产物目录。
 * @returns 真实目录与入口 HTML；产物缺失时为 undefined。
 */
async function findDist(source: string | URL): Promise<{ dir: string; index: string } | undefined> {
  try {
    const dir = await realpath(source)
    return { dir, index: await readFile(join(dir, 'index.html'), 'utf8') }
  } catch {
    return undefined
  }
}

/**
 * 前端产物来源：只有测试会设 `HARNESS_DIST`。
 *
 * 未设置时用仓库里的 `apps/client/dist/`；设置时当作产物目录。`HARNESS_DIST`
 * 指向的目录也必须带 `index.html`，否则启动报错。
 * @returns 产物目录。
 */
function distSource(): string | URL {
  const value = process.env.HARNESS_DIST
  if (value === undefined || value === '') return DIST_DIR
  return value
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
    } catch (error) {
      warnings.push(`${dirent.name}：package.json 不是合法 JSON，已跳过（${error instanceof Error ? error.message : String(error)}）`)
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
 * 文件缺失表示没有禁用；文件存在但 JSON/形状非法时直接报错，不能把
 * “配置坏了”解释成“什么都没禁用”。
 * @param root - 插件根目录的绝对路径。
 * @returns 被禁用的插件 id。
 */
async function readUiPluginDisabled(root: string): Promise<string[]> {
  const file = join(root, 'config.json')
  const text = await readFile(file, 'utf8').catch(() => undefined)
  if (text === undefined) return []
  let config: unknown
  try {
    config = JSON.parse(text)
  } catch (error) {
    throw new Error(`ui plugin config "${file}" is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!isRecord(config)) {
    throw new Error(`ui plugin config "${file}" must be an object`)
  }
  if (config.disabled === undefined) return []
  if (!Array.isArray(config.disabled)) {
    throw new Error(`ui plugin config "${file}".disabled must be an array`)
  }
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
 * 一个会话实际使用的 harness 选项。
 *
 * Web 是薄入口：route / generation / retries / sandbox / cwd 的合并交给
 * `@new-harness/base` 的 `assembleHarnessOptions()`（内部就是
 * `resolveHarnessOptions()`），这里只决定显式层是什么——host options 加上本次
 * 会话的 sessionId。Web 不读 `settings.json`：这一层缺席，与
 * SDK/headless 一致。
 *
 * @param profile - 当前生效的 profile（热重载后是新解析结果）。
 * @param source - 宿主选项；显式字段压过 profile 行。
 * @param target - 本次要开的会话：sessionId 覆盖宿主选项。
 * @param base - 已解析的 cwd 与数据根 home。
 * @returns 交给 createHarness 的选项。
 */
export function webHarnessOptions(
  profile: ResolvedProfile,
  source: HarnessOptions,
  target: { readonly sessionId?: string; readonly mode?: string },
  base: { readonly cwd: string; readonly home: string },
): HarnessOptions {
  return assembleHarnessOptions({
    ...source,
    profile,
    ...(target.sessionId === undefined ? {} : { sessionId: target.sessionId }),
    // 模式只在创建/恢复时选：显式 mode 覆盖会话头里存的值，并写回会话头。
    ...(target.mode === undefined ? {} : { mode: target.mode }),
    cwd: base.cwd,
    home: base.home,
  })
}

/**
 * 读一个模式文件：文件优先，回落到内置模式。
 *
 * 与 `@new-harness/mode` 的 `loadMode()` 同一条规则，但这里还要给客户端文件原文：
 * 未知 id 返回 undefined（路由回 404），文件不合法则抛出（500）。
 * @param home - harness home。
 * @param id - 模式 id。
 * @returns 模式、是否内置与文件原文；未知 id 时为 undefined。
 */
async function readModeDetail(
  home: string,
  id: string,
): Promise<{ mode: AgentMode; builtin: boolean; content: string } | undefined> {
  const file = modeFile(home, id)
  let text: string | undefined
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  if (text !== undefined) {
    const mode = parseModeText(text, file)
    if (mode.id !== id) {
      throw new Error(`${file}: mode id "${mode.id}" must match the file name "${id}"`)
    }
    return { mode, builtin: false, content: text }
  }
  const builtin = builtinMode(id)
  if (builtin === undefined) return undefined
  return { mode: builtin, builtin: true, content: formatMode(builtin) }
}

/**
 * 校验一段模式文本并确认 id 与请求一致。
 *
 * 能力表与组织方式的矛盾在这里就失败：坏模式不能先落盘再在启动时报错。
 * @param id - 请求里的模式 id。
 * @param content - 文件原文。
 * @returns 已规范化的模式。
 */
function validateModeText(id: string, content: string): AgentMode {
  const mode = parseModeText(content, `mode "${id}"`)
  if (mode.id !== id) {
    throw new Error(`mode id "${mode.id}" must match the requested id "${id}"`)
  }
  assertOrganizationCapabilities(mode)
  return mode
}

/** `/api/profile` 的响应体：当前 profile 的组合结果。 */
interface ProfileStatus {
  /** profile 名；清单里写了 `name` 时以清单为准。 */
  readonly name: string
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
 * 计算一次 `/api/profile` 快照：解析清单、加载 bundle、按 compose 打补丁。
 *
 * `rows` 是真实挂载结果而不是清单声明的行；`warnings` 把 profile 解析期与
 * compose 覆盖期的提示合成一份，调用方不需要分别取。
 *
 * @param resolved - 已解析的 profile。
 * @returns 可直接序列化为响应的快照。
 */
async function readProfileStatus(resolved: ResolvedProfile): Promise<ProfileStatus> {
  const bundles = resolved.dir === undefined
    ? await loadBundles(resolved.bundles)
    : await loadBundles(resolved.bundles, { baseDir: resolved.dir })
  // 与组装期同一条覆盖链：rows[] 的 config/disabled 也在这里生效，否则
  // /api/profile 的 rows 快照与真正挂载的行会各算一套。
  const composed = resolveComposeRows(bundles, profileOverrides(bundles, resolved))
  return {
    name: resolved.name,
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
 * 把会话最近一步的上下文压力投影成 API 载荷。
 *
 * 压力来自 record 的 `request/header` 估算字段；没有可读估算时返回 undefined，
 * 不补 0、不猜窗口。
 * @param events - 会话 record 事件。
 * @returns 有估算时的载荷；没有估算时 undefined。
 */
function contextOf(events: readonly RecordEvent[]): ContextPressurePayload | undefined {
  const latest = measureContext(events).latest
  if (latest === undefined) return undefined
  return {
    estimatedInputTokens: latest.estimate.total,
    ...(latest.contextWindow === undefined ? {} : { contextWindow: latest.contextWindow }),
    ...(latest.ratio === undefined ? {} : { ratio: latest.ratio }),
    partial: latest.partial,
  }
}

/**
 * 汇总一个会话的模型用量与成本。
 *
 * 模型调用来自 `samplesFromEvents()`；价格表缺失时不猜金额，只给 token 与
 * `unknownCalls`。
 * @param events - 会话 record 事件。
 * @param dataHome - profile 数据根，`pricing.json` 所在目录。
 * @param sessionId - 会话 id。
 * @returns `/api/usage` 载荷。
 */
function usageOf(events: readonly RecordEvent[], dataHome: string, sessionId: string): UsagePayload {
  const samples = samplesFromEvents(events)
  const summary = summarizeCost(samples, loadPricing(dataHome))
  let inputTokens = 0
  let outputTokens = 0
  const perModel = new Map<string, { calls: number; inputTokens: number; outputTokens: number }>()
  for (const sample of samples) {
    inputTokens += sample.usage.inputTokens
    outputTokens += sample.usage.outputTokens
    const row = perModel.get(sample.model) ?? { calls: 0, inputTokens: 0, outputTokens: 0 }
    row.calls += 1
    row.inputTokens += sample.usage.inputTokens
    row.outputTokens += sample.usage.outputTokens
    perModel.set(sample.model, row)
  }
  const costByModel = new Map(summary.models.map((row) => [row.model, row.total]))
  const models: UsageModelRow[] = [...perModel.entries()]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([model, row]) => ({
      model,
      ...row,
      ...(costByModel.has(model) ? { total: costByModel.get(model) } : {}),
    }))

  // 节点归属随旧模式设计一起删除：会话只按模型汇总用量，不再按 step 的
  // node/phase 归属（record 的 step/start 也不再带这两个字段）。
  const context = contextOf(events)
  return {
    schemaVersion: 1,
    sessionId,
    calls: samples.length,
    inputTokens,
    outputTokens,
    ...(summary.models.length === 0 ? {} : { currency: summary.currency, total: summary.total }),
    models,
    unknownCalls: summary.unknownCalls,
    ...(context === undefined ? {} : { context }),
  }
}

/**
 * 用当前会话的模型做一次模式路由：把一条用户消息（连同可选的最近对话）判给
 * 某个已定义的模式。
 *
 * 路由是一次真实的模型调用，不是关键词匹配；它不写会话记录，也不产生助手
 * 消息。模型回复里找不到已知模式时直接报错，不默默回落。
 * @param harness - 提供 LLM 与当前模型选择的 harness。
 * @param home - 数据根，模式文件所在目录。
 * @param message - 用户的新消息。
 * @param context - 客户端给的最近对话摘要；没有时只看新消息。
 * @param surfaces - 客户端当前可召唤的表面（id + 标题），用于“看会话”这类界面请求。
 * @returns 选中的模式、理由，以及可选的界面动作。
 */
async function routeModeIntent(
  harness: Harness,
  home: string,
  message: string,
  context?: string,
  surfaces?: readonly { readonly id: string; readonly title: string }[],
): Promise<ModeRouteResult> {
  const modes = await loadModes(home)
  if (modes.length === 0) throw new Error('没有可路由的 Agent 模式')
  const list = modes.map((mode) => `- ${mode.id}${mode.description === undefined ? '' : `：${mode.description}`}`).join('\n')
  const surfaceList = surfaces === undefined || surfaces.length === 0
    ? ''
    : surfaces.map((surface) => `- ${surface.id}：${surface.title}`).join('\n')
  const system = [
    '你是 Harness 的路由器。每条消息先判两类之一：界面动作，或 Agent 任务。',
    '界面动作是用户要系统对应用自身做事：看/打开/显示某个表面、清空全部会话、新建会话、查看当前方式。',
    ...(surfaceList === '' ? [] : ['可召唤的表面：', surfaceList]),
    '可路由的 Agent 模式：',
    list,
    '界面动作表：',
    '- 看/打开/显示某个表面 → ui={"kind":"open-surface","surface":"<上面的 id>"}',
    '- 清空全部会话/删除全部会话 → ui={"kind":"clear-sessions"}',
    '- 新开会话/新建会话 → ui={"kind":"new-session"}',
    '- 询问现在是什么模式/方式/当前运行方式 → ui={"kind":"inspect-mode"}',
    '硬规则：',
    '1. 只要消息属于上面任一界面动作，JSON 必须带 ui；只给 mode、不带 ui 视为错误。',
    '2. 不是界面动作时，ui 必须是 null，不能省略。',
    '3. 不是界面动作才按任务选 mode：普通聊天/问答/解释 → chat；需要读文件、改工作区、执行命令或调用工具 → react；需要先给计划再执行 → plan-execute；用户明确要求某个自定义模式，或意图与某模式描述相符 → 对应模式；不确定时选 chat。',
    '4. 只能输出一行 JSON，字段固定为 mode、ui、reason；不要 markdown、不要解释。',
    '示例：',
    '{"mode":"chat","ui":{"kind":"open-surface","surface":"sessions"},"reason":"看会话"}',
    '{"mode":"chat","ui":{"kind":"inspect-mode"},"reason":"核对当前方式"}',
    '{"mode":"chat","ui":null,"reason":"普通问候"}',
    '{"mode":"react","ui":null,"reason":"需要读文件"}',
  ].join('\n')
  const content = context === undefined
    ? `新消息：${message}`
    : `最近对话：\n${context}\n\n新消息：${message}`
  const selection = harness.modelSelection
  const call = async (messages: Parameters<typeof harness.ctx.llm.call>[0]['messages']): Promise<string> => {
    const reply = await harness.ctx.llm.call({
      route: { provider: selection.provider, model: selection.model },
      messages,
      maxTokens: 260,
      temperature: 0,
    })
    return reply.text.trim()
  }
  const ids = modes.map((mode) => mode.id)
  const surfaceIds = new Set((surfaces ?? []).map((surface) => surface.id))

  /**
   * 解析一行 JSON；没有 ui 字段时 hasUi 为 false，交给修复轮，不在本地默默补 null。
   */
  const parseRoute = (raw: string): { selected?: string; reason?: string; ui?: ModeRouteUi; hasUi: boolean } => {
    const json = raw.match(/\{[\s\S]*\}/)
    if (json === null) return { hasUi: false }
    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(json[0]) as Record<string, unknown>
    } catch {
      return { hasUi: false }
    }
    const hasUi = Object.prototype.hasOwnProperty.call(parsed, 'ui')
    const selected = typeof parsed.mode === 'string' && ids.includes(parsed.mode) ? parsed.mode : undefined
    const reason = typeof parsed.reason === 'string' && parsed.reason.trim() !== ''
      ? parsed.reason.trim()
      : undefined
    let ui: ModeRouteUi | undefined
    if (hasUi && parsed.ui !== null) {
      if (typeof parsed.ui !== 'object') {
        throw new Error(`模式路由的 ui 不是对象（模型回复：${raw.slice(0, 120)}）`)
      }
      const action = parsed.ui as { kind?: unknown; surface?: unknown }
      if (action.kind === 'open-surface') {
        if (typeof action.surface !== 'string' || !surfaceIds.has(action.surface)) {
          throw new Error(`模式路由给出了不存在的表面（模型回复：${raw.slice(0, 120)}）`)
        }
        ui = { kind: 'open-surface', surface: action.surface }
      } else if (action.kind === 'clear-sessions' || action.kind === 'new-session' || action.kind === 'inspect-mode') {
        ui = { kind: action.kind }
      } else {
        throw new Error(`模式路由给出了未知的 ui 动作（模型回复：${raw.slice(0, 120)}）`)
      }
    }
    return { selected, reason, ui, hasUi }
  }

  let text = await call([systemMessage(system), userMessage(content)])
  let routed = parseRoute(text)
  if (!routed.hasUi) {
    // 模型漏了 ui 字段：只修一次，不把“没给动作”当成“没有动作”。
    text = await call([
      systemMessage(system),
      userMessage(content),
      assistantMessage(text),
      userMessage('上一条输出缺少 ui 字段。严格按固定 schema 重写一次：有界面动作就给 ui；没有就写 "ui": null。不要解释，只输出一行 JSON。'),
    ])
    routed = parseRoute(text)
  }
  if (!routed.hasUi) {
    throw new Error(`模式路由没有给出 ui 字段（模型回复：${text.slice(0, 120)}）`)
  }
  if (routed.ui !== undefined) {
    return { mode: routed.selected ?? 'chat', ...(routed.reason === undefined ? {} : { reason: routed.reason }), ui: routed.ui }
  }
  if (routed.selected === undefined) {
    throw new Error(`模式路由没有给出已知模式（模型回复：${text.slice(0, 120)}）`)
  }
  return {
    mode: routed.selected,
    ...(routed.reason === undefined ? {} : { reason: routed.reason }),
  }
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
    ...baseOptions
  } = options
  const bindHost = options.host ?? '127.0.0.1'
  // 默认本机部署是「loopback 绑定 + 可选 token」：无 token 时用 Host allowlist
  // 挡 DNS rebinding。非 loopback 绑定没有这层保护，必须显式 token，否则不启动。
  const loopbackBind = isLoopbackBindHost(bindHost)
  const auth = createTokenAuth({ ...(options.token === undefined ? {} : { token: options.token }) })
  if (!loopbackBind && auth === undefined) {
    throw new Error(
      `refusing to bind ${bindHost} without a token; pass --token (or HARNESS_WEB_TOKEN) or bind 127.0.0.1`,
    )
  }
  // profile 与派生的选项会被热重载替换，所以用 let；闭包在调用时读当前值。
  let resolvedProfile = await loadProfile(baseHome, profileName)
  for (const warning of resolvedProfile.warnings) process.stderr.write(`profile: ${warning}\n`)
  /** `/api/status` 与 `/api/models` 展示用的路由；没有显式值时是 createHarness 缺省。 */
  let route: typeof DEFAULT_ROUTE = DEFAULT_ROUTE
  /**
   * 用一份解析后的 profile 刷新展示路由。
   *
   * 路由本身由 `webHarnessOptions()`（也就是 `resolveHarnessOptions()`）算，
   * 与每个会话真正传给 `createHarness` 的那份是同一套规则。
   * @param next - 要生效的 profile。
   */
  const applyProfile = (next: ResolvedProfile): void => {
    resolvedProfile = next
    route = webHarnessOptions(next, baseOptions, {}, { cwd, home: dataHome }).route ?? DEFAULT_ROUTE
  }
  applyProfile(resolvedProfile)
  const build = async (
    target: { sessionId?: string; mode?: string },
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
    // 计划评审复用同一条审批通道：SSE `approval` 事件 + `POST /api/approval`。
    // 没有浏览器连接时挂起直到超时，超时按拒绝处理（计划保持激活）。
    const reviewPlan = options.reviewPlan ?? (async (request: { plan: string }) => ({
      approved: await approvalBroker.askPlan({
        plan: request.plan,
        ...(sessionId === undefined ? {} : { sessionId }),
      }),
    }))
    const harness = await createHarness({
      ...webHarnessOptions(resolvedProfile, source, target, { cwd, home: dataHome }),
      approve,
      reviewPlan,
    })
    for (const warning of harness.composeWarnings) process.stderr.write(`profile: ${warning}\n`)
    sessionId = harness.sessionId
    return harness
  }
  const initial: Harness = await build({}, baseOptions)
  let profileStatus: ProfileStatus = await readProfileStatus(resolvedProfile)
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
      nextStatus = await readProfileStatus(next)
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
  const authorized = (request: IncomingMessage): boolean => {
    // 跨站写请求由 host-api 在每条 /api/* 上判；这里只处理页面与 /api/profile，
    // 两者都是 GET，不再重复求值同一判据。
    if (auth === undefined) return true
    if (auth.check(request.headers.authorization)) return true
    const query = tokenFromUrl(request.url)
    return query !== undefined && auth.check(`Bearer ${query}`)
  }
  const api = createHarnessApi({
    harness: () => sessionHost.active,
    requireLoopbackHost: loopbackBind,
    authorize: authorized,
    listSessions: async () => {
      const rows = await listSessions(dataHome)
      // 会话列表行来自 SessionSummary，它不带模式；模式在会话头里，逐条补上。
      return await Promise.all(rows.map(async (row) => {
        const meta = await readSessionMeta(dataHome, row.id).catch(() => undefined)
        return { ...row, ...(meta?.mode === undefined ? {} : { mode: meta.mode }) }
      }))
    },
    listModes: async () => {
      const modes = await loadModes(dataHome)
      // 有同名文件就是磁盘定义（builtin=false）；否则是内置模式。
      return await Promise.all(modes.map(async (mode) => ({
        id: mode.id,
        ...(mode.description === undefined ? {} : { description: mode.description }),
        builtin: !(await stat(modeFile(dataHome, mode.id)).then((info) => info.isFile()).catch(() => false)),
      })))
    },
    readMode: (id) => readModeDetail(dataHome, id),
    validateMode: (id, content) => validateModeText(id, content),
    saveMode: async (id, content) => {
      const mode = validateModeText(id, content)
      await writeMode(dataHome, mode)
      return mode
    },
    deleteMode: async (id) => await unlink(modeFile(dataHome, id)).then(() => true).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw error
    }),
    trace: async (sessionId) => {
      try {
        return { schemaVersion: 1, sessionId, trace: await readTrace(dataHome, sessionId) }
      } catch (error) {
        // 未知会话由 routes 变成 404；当前会话还没落盘时按空轨迹显示空态。
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return sessionId === sessionHost.active.sessionId
            ? { schemaVersion: 1, sessionId, trace: [] }
            : undefined
        }
        throw error
      }
    },
    searchSessions: async (query, options) => await searchSessions(dataHome, query, options),
    switchSession: async (target) => {
      const next = await sessionHost.switch(target)
      return { sessionId: next.sessionId }
    },
    switchMode: async (mode) => {
      const next = await sessionHost.switchMode(sessionHost.active.sessionId, mode)
      return { sessionId: next.sessionId, mode: next.mode.id }
    },
    routeMode: async (message, context, surfaces) => await routeModeIntent(sessionHost.active, dataHome, message, context, surfaces),
    clearSessions: async () => {
      // 先建好新的空会话，再释放旧 host 与删除旧记录；新会话不在待删列表里。
      const rows = await listSessions(dataHome)
      const fresh = await build({})
      const previous = sessionHost
      sessionHost = new SessionHost({ initial: fresh, create: async (target) => build(target) })
      try {
        await previous.dispose()
      } catch {
        // 旧 host 释放失败不阻止清理；文件仍在，下一次启动还能恢复。
      }
      let removed = 0
      for (const row of rows) {
        if (row.id === fresh.sessionId) continue
        try {
          await unlink(join(dataHome, 'sessions', `${row.id}.jsonl`))
          removed += 1
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
      }
      return { removed, sessionId: fresh.sessionId }
    },
    forkSession: async (input) => await forkSession(dataHome, input.sessionId, {
      ...(input.atSeq === undefined ? {} : { atSeq: input.atSeq }),
    }),
    approvalBroker,
    harnessFor: (sessionId) => sessionHost.get(sessionId),
    listSubagents: () => sessionHost.active.ctx.subagents.list().map((activation) => ({
      childId: String(activation.childId),
      parentId: String(activation.parentId),
      name: activation.name,
      depth: activation.depth,
    })),
    stopSubagent: (childId) => sessionHost.active.ctx.subagents.stop(childId),
    reloadPlugin: async (name) => await sessionHost.active.ctx.pluginHost.reload(name),
    disablePlugin: async (name) => { await sessionHost.active.ctx.pluginHost.disable(name); return sessionHost.active.ctx.pluginHost.list().find((plugin) => plugin.name === name) },
    enablePlugin: async (name) => await sessionHost.active.ctx.pluginHost.enable(name),
    installPlugin: async (path) => await sessionHost.active.ctx.pluginHost.install(path),
    installPluginSpec: async (spec) => (await sessionHost.active.ctx.pluginHost.installFromRegistry(spec)).plugin,
    removePlugin: async (name) => await sessionHost.active.ctx.pluginHost.remove(name),
    listPlugins: () => sessionHost.active.ctx.pluginHost.list().map((plugin) => ({
      name: plugin.name,
      ...(plugin.version === undefined ? {} : { version: plugin.version }),
      ...(plugin.status === undefined ? {} : { status: plugin.status }),
      ...(plugin.error === undefined ? {} : { error: plugin.error }),
      ...(plugin.description === undefined ? {} : { description: plugin.description }),
      ...(plugin.dependencies === undefined ? {} : { dependencies: plugin.dependencies }),
      // 清单的工具/服务权限只是声明（安装契约），不是安全边界。
      ...(plugin.permissions === undefined ? {} : { permissions: plugin.permissions }),
      ...(plugin.contentHash === undefined ? {} : { contentHash: plugin.contentHash }),
      ...(plugin.source === undefined ? {} : { source: plugin.source }),
    })),
    status: () => {
      const context = contextOf(sessionHost.active.record.events())
      return {
        schemaVersion: 1,
        sessionId: sessionHost.active.sessionId,
        home: dataHome,
        cwd,
        // 状态面报告会话当前选择（切换过之后与配置面默认路由不同）。
        model: sessionHost.active.modelSelection.model,
        provider: sessionHost.active.modelSelection.provider,
        // 状态面只报告宿主真的知道的事实：关闭过程中 accepting 为 false。
        // 存储健康没有独立探测，不在这里伪造。
        accepting: !closing,
        closing,
        plan: sessionHost.active.planning,
        ...(context === undefined ? {} : { context }),
      }
    },
    models: async () => {
      const llm = sessionHost.active.ctx.llm
      // 每次请求都向端点发现：目录没有静态来源，响应里的 models 是这次刷新的缓存。
      const failures = new Map<string, string>()
      for (const provider of llm.listProviders()) {
        try {
          await llm.refreshModels(provider.id)
        } catch (error) {
          // 没有探测函数的 provider 只是不支持发现，不算目录失败。
          if ((error as { code?: unknown } | null)?.code === 'LLM_DISCOVERY_UNSUPPORTED') continue
          failures.set(provider.id, error instanceof Error ? error.message : String(error))
        }
      }
      const providers = llm.listProviders().map((provider) => {
        const catalogError = provider.catalogError ?? failures.get(provider.id)
        return {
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
          ...(catalogError === undefined ? {} : { catalogError }),
        }
      })
      return {
        schemaVersion: 1,
        default: { model: route.model, provider: route.provider },
        primaryRoutes: [{ name: 'primary', model: route.model, provider: route.provider }],
        selection: sessionHost.active.modelSelection,
        providers,
        llmWarnings: sessionHost.active.llmWarnings,
      }
    },
    usage: () => usageOf(sessionHost.active.record.events(), dataHome, sessionHost.active.sessionId),
    tree: (path) => listDirectory(cwd, path),
    file: (path) => readTextFile(cwd, path),
  })

  const dist = await findDist(distSource())
  if (dist === undefined) {
    throw new Error(
      'client build not found: run "npm run build:client" first (or point HARNESS_DIST at a built directory)',
    )
  }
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
      // loopback 部署的 Host allowlist 覆盖宿主自己应答的路由（页面、静态、SSE、
      // /api/profile）；`/api/*` 由 host-api 用同一判据再拦一次。
      if (loopbackBind && !isLoopbackHostHeader(request.headers.host)) {
        response.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
        response.end('host not allowed\n')
        return
      }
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
  const host = bindHost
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
