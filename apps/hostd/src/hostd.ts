/**
 * 最小 Web host：HTTP 提供单页聊天与 `/api/*`，SSE 推送增量。
 *
 * 本机单用户：可选 Bearer token；`SessionHost` 在已打开的会话间切换，但同一
 * 时刻只处理一条消息，并发 POST 返回 409。
 * 流式事件复用 loop/delta 与 record/append，不新增核心概念。
 *
 * @module @new-harness/hostd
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
import { assertModeCapabilities } from '@new-harness/loop'
import { mountAction } from '@new-harness/action'
import type { ActionHost } from '@new-harness/action'
import { resolveHarnessHome, sessionFile } from '@new-harness/home-paths'
import { DEFAULT_PROFILE_NAME, loadBundles, loadProfile, profileDataHome, profileOverrides, resolveComposeRows, watchProfile } from '@new-harness/profile'
import type { ResolvedProfile } from '@new-harness/profile'
import { SelfModifyTool } from '@new-harness/tool-self-modify'
import { expandSlashText, listCommandSummaries } from '@new-harness/command'
import { createApprovalBroker, createHarnessApi, isLoopbackBindHost, isLoopbackHostHeader, isSameOriginRequest, isStateChangingMethod, LlmConfigError } from '@new-harness/host-api'
import { CapabilityHostError, argsHashOf, createCapabilityDaemon, createCapabilityRuntime, createGestureStore, foldCapabilityEvents, loadBundledCapabilities, publishCapabilityDaemon, unpublishCapabilityDaemon, validateActionArgs } from '@new-harness/capability-runtime'
import type { CapabilityRuntime, GestureStore } from '@new-harness/capability-runtime'
import { LeaseError, openHomeLease } from './lease.ts'
import type { HomeLease } from './lease.ts'
import { addNote, readNotes } from './notes.ts'
import { planProfileEdit, profileEditorSnapshot, readProfileSource } from './profile-editor.ts'
import type { ContextPressurePayload, FilePayload, LlmConfigPayload, LlmConfigProvider, LlmConfigUpdate, ModeRouteResult, ModelsProviderModel, TreePayload, UsageModelRow, UsagePayload } from '@new-harness/host-api'
import { createTokenAuth, tokenFromUrl } from '@new-harness/auth'
import { SessionHost } from '@new-harness/host-sessions'
import { searchSessions } from '@new-harness/session-query'
import { forkSession, listSessions, readSessionEvents, readSessionMeta } from '@new-harness/session-persistence-jsonl'
import { readTrace } from '@new-harness/session-trace'
import { loadPricing, samplesFromEvents, summarizeCost } from '@new-harness/llm-pricing'
import { measureContext } from '@new-harness/llm-token-meter'
import { configError } from '@new-harness/llm'
import { sessionModelJudge } from '@new-harness/judge'
import type { LlmModelInfo, LlmProviderConfig } from '@new-harness/llm'
import { BUILTIN_PROVIDER_IDS, loadProviderConfig } from '@new-harness/bundle-core'
import type { LlmProviderProtocol } from '@new-harness/bundle-core'
import type { LlmDeploymentDefault, LlmJudgeRoute } from '@new-harness/bundle-core'
import { writeFileAtomic } from '@new-harness/atomic-write'
import type { RecordEvent } from '@new-harness/record'

/**
 * `startHostd()` 的选项。
 *
 * 不含 `HarnessOptions.profile`：Web 入口的 `profile` 是 profile 名（`--profile`），
 * 服务端自己 `loadProfile()` 后把解析结果传给 `createHarness`。
 */
export interface HostdOptions extends Omit<HarnessOptions, 'profile'> {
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
export interface Hostd {
  /** 根地址。 */
  readonly url: string
  /** 当前会话 id。 */
  readonly sessionId: string
  /** 停止 HTTP 服务并释放 harness。 */
  close(): Promise<void>
}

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

/** 能力激活的 HTTP 前缀；语义在 capability-runtime 的 host 模块里，这里只做传输。 */
const CAPABILITY_PREFIX = '/api/capability/'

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
const UI_PLUGIN_SLOTS: ReadonlySet<string> = new Set(['stage', 'overlay', 'inspector', 'dock'])

/** 文件事件到 revision 重算之间的去抖窗口。 */
const UI_WATCH_DEBOUNCE_MS = 200

/** 监听不可用时的轮询间隔；插件目录缺失时从这里起步。 */
const UI_WATCH_POLL_MS = 1000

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

/** 插件在 `newHarness.client.rows` 里声明的一行。 */
interface UiPluginRow {
  /** slot 内唯一的行标识；与客户端内建行同 id 时覆盖它。 */
  readonly id: string
  /** 行所属挂载点。 */
  readonly slot: 'stage' | 'overlay' | 'inspector' | 'dock'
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
/**
 * 产品级 system 上下文：解释“自我修改/自我迭代”在本产品里的真实含义。
 *
 * 这不是某个审批或发布实现；它只防止 agent 把“改产品自己”误解成直接编辑
 * 当前运行源码，或把“没有热更新”误解成“不支持自我迭代”。
 */
const SELF_ITERATION_CONTEXT = [
  '你是 Harness 产品里的 agent。',
  '讨论 Harness 或插件的改动时，先弄清用户在哪一步遇到困难，对照已有能力和创作者写下的边界。说出你建议保留、合并或舍弃什么及其理由，用一次具体操作问清会改变方向的分歧。想法本身不授权修改。',
  '用户明确交给你判断时，自己取舍并验证。沟通困难时换成例子和前后效果，用户不想讨论就停止追问，在已授权范围内推进。',
  '在本产品里，“自我修改/自我迭代/自我优化/改产品自己”不是直接修改当前正在运行的源码，也不是热更新当前进程。',
  '它的真实路径是：用 self_modify 工具创建候选 worktree；子 agent 只能在候选里改；构建 candidate；用户 preview 后 keep 或 cancel。当前进程继续使用已加载的版本，直到 supervisor 切换 release。',
  '如果 self_modify 在本次运行里不可用，要直接说明当前方式没有这个工具、因此无法发起修改，不要假装已经改过；不要把“自我修改”等同于编辑仓库源码。',
].join('\n')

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
 * 模式的组织方式要求的运行时能力，在这个 harness 上是否真的可用。
 *
 * `assertModeCapabilities` 的拒绝在这里是“不可路由”这个答案，不是要绕过的异常：
 * 探测失败就返回 false，由调用方决定候选集。
 * @param harness - 当前 harness（提供 ctx 与能力 service）。
 * @param mode - 模式。
 * @returns 可路由时为 true。
 */
function canMountMode(harness: Harness, mode: AgentMode): boolean {
  try {
    assertModeCapabilities(harness.ctx, mode)
    return true
  } catch {
    return false
  }
}

/** 宿主用到的 LLM 注册表类型。 */
type LlmService = Harness['ctx']['llm']

/** `<home>/llm.json` 的当前格式：一条 provider 一个条目，条目里是已校验的字段；顶层可选部署默认模型与判定者模型。 */
interface LlmConfigDocument {
  /** 格式版本；写回时固定为当前版本。 */
  readonly schemaVersion: 1
  /** 按 provider id 索引的记录。 */
  readonly providers: Record<string, LlmProviderRecord>
  /** 部署默认模型；文件里没写或写坏时不出现。 */
  readonly default?: LlmDeploymentDefault
  /** 判定者专用的模型路由；文件里没写或写坏时不出现。 */
  readonly judge?: LlmJudgeRoute
}

/**
 * `llm.json` 里的一条 provider 记录。
 *
 * `protocol` 与 `label` 属于文件层：它们决定这个 id 用哪套协议挂载、叫什么名字，
 * 不交给 `configure()`。保存链路必须原样带回——否则改一次 baseURL 就把端点实例
 * 写回成一个当前部署不认识的预设 id。
 */
type LlmProviderRecord = LlmProviderConfig & {
  /** 声明这条记录是端点实例时才有。 */
  readonly protocol?: LlmProviderProtocol
  /** 端点展示名；`protocol` 存在时才有意义。 */
  readonly label?: string
}

/**
 * 从一条记录里取 `configure()` 认的那部分。
 * @param record - 文件里的记录。
 * @returns 只有配置字段的对象。
 */
function configOf(record: LlmProviderRecord): LlmProviderConfig {
  const { protocol, label, ...config } = record
  return config
}

/** 读一个 provider 当前生效的端点；只用于配置页展示，不参与调用。 */
interface ProviderEndpoint {
  /** 生效 baseURL。 */
  readonly baseURL?: string
  /** 生效的密钥环境变量名。 */
  readonly apiKeyEnv?: string
}

/**
 * 把已存的密钥压成掩码。
 * @param key - 明文密钥。
 * @returns 前 3 位 + 四个圆点 + 后 4 位；短于 8 位的整串掩掉。
 */
function maskApiKey(key: string): string {
  return key.length < 8 ? '••••' : `${key.slice(0, 3)}••••${key.slice(-4)}`
}

/**
 * 算一个 provider 当前生效的端点。
 *
 * 解析顺序与三个适配器里的 `create*ProviderFromConfig()` 一致：`llm.json` 的
 * 覆盖、环境变量、描述默认值。这里只做展示，调用路径仍由适配器自己解析。
 * @param provider - 注册表给出的 provider 视图。
 * @param stored - `llm.json` 里该 provider 的已校验配置。
 * @returns 生效的 baseURL 与密钥环境变量名。
 */
function endpointOf(
  provider: { readonly defaultBaseURL?: string; readonly baseURLEnv?: readonly string[]; readonly apiKeyEnv?: readonly string[] },
  stored: { readonly baseURL?: string; readonly apiKeyEnv?: string } | undefined,
): ProviderEndpoint {
  const baseURL = stored?.baseURL
    ?? provider.baseURLEnv?.map((name) => process.env[name]).find((value) => value !== undefined && value.trim() !== '')
    ?? provider.defaultBaseURL
  const apiKeyEnv = stored?.apiKeyEnv ?? provider.apiKeyEnv?.[0]
  return {
    ...(baseURL === undefined ? {} : { baseURL }),
    ...(apiKeyEnv === undefined ? {} : { apiKeyEnv }),
  }
}

/**
 * 把注册表的模型目录投影成 `/api/models` 与 `/api/llm` 共用的模型行。
 * @param models - 注册表缓存的模型元数据。
 * @returns JSON 形状的模型行，未声明的字段不出现。
 */
function providerModelsOf(models: readonly LlmModelInfo[]): ModelsProviderModel[] {
  return models.map((model) => ({
    id: model.id,
    ...(model.label === undefined ? {} : { label: model.label }),
    ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
    ...(model.maxOutputTokens === undefined ? {} : { maxOutputTokens: model.maxOutputTokens }),
    ...(model.reasoningEfforts === undefined ? {} : { reasoningEfforts: model.reasoningEfforts }),
    ...(model.inputModalities === undefined ? {} : { inputModalities: model.inputModalities }),
    ...(model.systemPromptUpdate === undefined ? {} : { systemPromptUpdate: model.systemPromptUpdate }),
    ...(model.priceIn === undefined ? {} : { priceIn: model.priceIn }),
    ...(model.priceOut === undefined ? {} : { priceOut: model.priceOut }),
  }))
}

/**
 * 向每个已挂载 provider 的端点刷新模型目录。
 *
 * 不支持发现的 provider 只是没有目录，不算失败；其余失败记下原因，让调用方把它
 * 放进 `catalogError`。这个函数不抛错：一次目录刷新失败不该让整个设置页失败。
 * @param llm - 注册表。
 * @returns 失败 provider 到原因文本的映射。
 */
async function refreshProviderCatalogs(llm: LlmService): Promise<ReadonlyMap<string, string>> {
  const failures = new Map<string, string>()
  for (const provider of llm.listProviders()) {
    try {
      await llm.refreshModels(provider.id)
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === 'LLM_DISCOVERY_UNSUPPORTED') continue
      failures.set(provider.id, describeError(error))
    }
  }
  return failures
}

/**
 * 拼一份 `/api/llm` 快照。
 *
 * 密钥只以掩码出现在结果里；`llm.json` 里的明文留在这一步的局部变量里，不进
 * 返回值，也不进错误文本。`default` 是文件里的部署默认模型：provider 未挂载时
 * 解析期就丢掉它（warning 进 `warnings`），这里不再第二次判定。
 * @param llm - 注册表。
 * @param home - harness home，`llm.json` 所在目录。
 * @param selection - 当前会话的模型选择。
 * @param refresh - 是否先刷新模型目录；保存链路已经刷新过时传 false。
 * @returns 与 `GET /api/llm` 同形状的载荷。
 */
async function llmConfigSnapshot(input: {
  readonly llm: LlmService
  readonly home: string
  readonly selection: { readonly provider: string; readonly model: string; readonly reasoningEffort?: string }
  readonly refresh: boolean
}): Promise<LlmConfigPayload> {
  const loaded = await loadProviderConfig(input.home, {
    knownProviders: input.llm.listProviders().map((provider) => provider.id),
  })
  const failures = input.refresh ? await refreshProviderCatalogs(input.llm) : new Map<string, string>()
  const providers: LlmConfigProvider[] = input.llm.listProviders().map((provider) => {
    const stored = loaded.providers[provider.id]
    const endpoint = endpointOf(provider, stored)
    const catalogError = provider.catalogError ?? failures.get(provider.id)
    return {
      id: provider.id,
      ...(provider.label === undefined ? {} : { label: provider.label }),
      ...(endpoint.baseURL === undefined ? {} : { baseURL: endpoint.baseURL }),
      ...(provider.defaultBaseURL === undefined ? {} : { defaultBaseURL: provider.defaultBaseURL }),
      ...(endpoint.apiKeyEnv === undefined ? {} : { apiKeyEnv: endpoint.apiKeyEnv }),
      apiKeyEnvSet: endpoint.apiKeyEnv !== undefined
        && (process.env[endpoint.apiKeyEnv] ?? '').trim() !== '',
      // 明文只在这里被读一次、换成掩码；它不会出现在返回值的其它字段里。
      ...(stored?.apiKey === undefined ? {} : { apiKeyMasked: maskApiKey(stored.apiKey) }),
      configured: provider.configured,
      ...(provider.error === undefined ? {} : { error: provider.error }),
      ...(catalogError === undefined ? {} : { catalogError }),
      models: providerModelsOf(provider.models),
    }
  })
  return {
    schemaVersion: 1,
    home: input.home,
    ...(loaded.default === undefined ? {} : { default: loaded.default }),
    ...(loaded.judge === undefined ? {} : { judge: loaded.judge }),
    ...(input.selection.reasoningEffort === undefined
      ? { selection: { provider: input.selection.provider, model: input.selection.model } }
      : { selection: {
        provider: input.selection.provider,
        model: input.selection.model,
        reasoningEffort: input.selection.reasoningEffort,
      } }),
    providers,
    warnings: loaded.warnings,
  }
}

/** `llm.json` 文件名；落在 harness home 下。 */
const LLM_CONFIG_FILE = 'llm.json'

/**
 * 读 `<home>/llm.json` 的当前文档；文件不存在时给出空文档。
 *
 * 文件存在却解析不了（坏 JSON、顶层不是对象、读失败）时直接失败：保存流程不能
 * 把一份坏文件悄悄覆盖掉，那等于丢掉用户原文件。`default` 在这里只做结构校验：
 * provider 是否已挂载由保存请求的校验负责，读-改-写不能因为当前 registry 不认识
 * 手写的 provider 就把这一行删掉。
 * @param home - harness home。
 * @returns 当前格式的文档。
 */
async function readLlmConfigDocument(home: string): Promise<LlmConfigDocument> {
  const loaded = await loadProviderConfig(home)
  const broken = loaded.warnings.find((warning) => /invalid JSON|top-level value must be an object|cannot read/.test(warning))
  if (broken !== undefined) throw new LlmConfigError(500, broken)
  return {
    schemaVersion: 1,
    providers: Object.fromEntries(
      Object.entries(loaded.providers).map(([id, config]) => {
        const declaration = loaded.endpoints[id]
        return [id, declaration === undefined
          ? { ...config }
          : { ...config, protocol: declaration.protocol, label: declaration.label }]
      }),
    ),
    ...(loaded.default === undefined ? {} : { default: loaded.default }),
    ...(loaded.judge === undefined ? {} : { judge: loaded.judge }),
  }
}

/**
 * 原子写入 `<home>/llm.json`。
 *
 * 复用 `@new-harness/atomic-write` 的 `writeFileAtomic`：同目录临时文件 + rename，
 * 读取方只会看到旧内容或完整的新内容。
 *
 * 权限：新文件按 POSIX `0600` 创建。Windows 上 Node 无法表达 POSIX 权限位
 * （`chmod` 只切只读位），那里文件的私密性由 `<home>` 目录的 ACL 决定——这是
 * 平台事实，不在文档里承诺 Windows 上的 0600。
 * @param home - harness home。
 * @param document - 要写的完整文档。
 */
async function writeLlmConfigDocument(home: string, document: LlmConfigDocument): Promise<void> {
  await writeFileAtomic(join(home, LLM_CONFIG_FILE), `${JSON.stringify(document, null, 2)}\n`, {
    permissions: 0o600,
  })
}

/**
 * 保存模型配置：校验、落盘、让当前会话立即生效并刷新目录。
 *
 * 一次请求可以只改 provider 配置、只改部署默认模型、只改判定者模型，或任意组合；
 * 先全部校验再落盘，任何校验失败都不动文件。`apiKey` 与 `apiKeyEnv` 互斥——写 key
 * 会清掉已存的 `apiKeyEnv`，写环境变量名会清掉已存的 key，不给凭据留第二个来源；
 * 只改路由时两个字段都不出现，provider 条目原样保留。
 *
 * 落盘成功后 provider 配置走 `ctx.llm.configure()` 立即生效并刷新模型目录；
 * `default` 走 `applyDefault`（由宿主把 route 与当前会话切过去）。`judge` 不立即
 * 生效也不需要：判定每次发送现读文件，所以写下去等于下一条消息就换人判。目录
 * 刷新失败不影响保存结果，原因进返回快照的 `catalogError`。
 * @param input - 注册表、home、当前会话选择读取器、默认模型应用器与请求体。
 * @returns 保存后的快照（与 GET 同形状）。
 */
async function saveLlmConfig(input: {
  readonly llm: LlmService
  readonly home: string
  readonly readSelection: () => { readonly provider: string; readonly model: string; readonly reasoningEffort?: string }
  readonly applyDefault: (next: LlmDeploymentDefault | undefined) => Promise<void>
  readonly update: LlmConfigUpdate
}): Promise<LlmConfigPayload> {
  const document = await readLlmConfigDocument(input.home)
  const providers: Record<string, LlmProviderRecord> = { ...document.providers }
  if (input.update.provider !== undefined) {
    const provider = input.llm.listProviders().find((entry) => entry.id === input.update.provider)
    if (provider === undefined) {
      throw new LlmConfigError(400, `unknown llm provider "${input.update.provider}"`)
    }
    const current = providers[provider.id] ?? {}
    const next: { -readonly [K in keyof LlmProviderRecord]: LlmProviderRecord[K] } = { ...current }
    if (input.update.baseURL !== undefined) {
      if (input.update.baseURL === null) delete next.baseURL
      else next.baseURL = input.update.baseURL
    }
    if (input.update.apiKey !== undefined) {
      if (input.update.apiKey === null) {
        delete next.apiKey
      } else {
        next.apiKey = input.update.apiKey
        // 凭据只有一个来源：写下 key 同时清掉环境变量名覆盖。
        delete next.apiKeyEnv
      }
    }
    if (input.update.apiKeyEnv !== undefined) {
      if (input.update.apiKeyEnv === null) {
        delete next.apiKeyEnv
      } else {
        next.apiKeyEnv = input.update.apiKeyEnv
        delete next.apiKey
      }
    }
    // 用注册表同一套校验判断这份配置能否生效；失败时文件保持不变。
    const problem = configError(next)
    if (problem !== undefined) throw new LlmConfigError(400, problem)
    providers[provider.id] = next
  }
  let nextDefault = document.default
  if (input.update.default !== undefined) {
    if (input.update.default === null) {
      nextDefault = undefined
    } else {
      const known = input.llm.listProviders().some((entry) => entry.id === input.update.default?.provider)
      if (!known) throw new LlmConfigError(400, `unknown llm provider "${input.update.default.provider}"`)
      nextDefault = Object.freeze({
        provider: input.update.default.provider,
        model: input.update.default.model,
      })
    }
  }
  let nextJudge = document.judge
  if (input.update.judge !== undefined) {
    if (input.update.judge === null) {
      nextJudge = undefined
    } else {
      const known = input.llm.listProviders().some((entry) => entry.id === input.update.judge?.provider)
      if (!known) throw new LlmConfigError(400, `unknown llm provider "${input.update.judge.provider}"`)
      nextJudge = Object.freeze({
        provider: input.update.judge.provider,
        model: input.update.judge.model,
      })
    }
  }
  await writeLlmConfigDocument(input.home, {
    schemaVersion: 1,
    providers,
    ...(nextDefault === undefined ? {} : { default: nextDefault }),
    // 判定者路由就在这里改；没有人传时读-改-写原样带回，否则保存一次 provider 就把它删掉。
    ...(nextJudge === undefined ? {} : { judge: nextJudge }),
  })
  if (input.update.provider !== undefined) {
    const applied = input.llm.configure(
      input.update.provider,
      configOf(providers[input.update.provider] ?? {}),
    )
    if (!applied.configured) {
      // 校验已经通过，走到这里说明注册表与本地校验规则不一致：这是真错误，报出去。
      throw new LlmConfigError(500, applied.error ?? `provider "${input.update.provider}" refused the saved config`)
    }
  }
  if (input.update.default !== undefined) await input.applyDefault(nextDefault)
  if (input.update.provider !== undefined) {
    // 目录随配置清空；这里立刻重新发现，让保存后的响应带上新目录。失败进 catalogError。
    await refreshProviderCatalogs(input.llm)
  }
  return await llmConfigSnapshot({
    llm: input.llm,
    home: input.home,
    selection: input.readSelection(),
    refresh: false,
  })
}

/**
 * 判一条用户消息该由哪个模式下一条接：调用判定层的那一次强制工具调用。
 *
 * 判据只有一处：每个模式自己写的目录说明。这里不写“什么情况派给谁”的规则、
 * 不做关键词短路、不解析自由文本——清单与答案形状都由判定层负责，失败抛出
 * 带分类的错误，由调用方决定照常开工并写一行原因。
 *
 * 它只判模式。让状态上屏是 present 的事，不在判定里。
 * @param harness - 提供 LLM 与当前模型选择的 harness。
 * @param home - 数据根，模式文件所在目录。
 * @param message - 用户的新消息。
 * @param context - 客户端给的最近对话摘要；没有时只看新消息。
 * @returns 选中的模式与理由。
 */
async function judgeModeIntent(
  harness: Harness,
  home: string,
  message: string,
  context?: string,
): Promise<ModeRouteResult> {
  const modes = await loadModes(home)
  if (modes.length === 0) throw new Error('没有可判定的 Agent 模式')
  // 判定者有自己的模型就用它：判一句话不值得动主模型，主模型正在限流时也不该
  // 连判定一起卡住。每次现读文件，改 `judge` 行不用重启；没配就复用会话当前模型。
  const configured = (await readLlmConfigDocument(home)).judge
  if (
    configured !== undefined
    && harness.ctx.llm.listProviders().every((provider) => provider.id !== configured.provider)
  ) {
    throw new Error(`判定者配置的 provider "${configured.provider}" 没有挂载`)
  }
  const judge = sessionModelJudge({
    llm: harness.ctx.llm,
    route: () => configured ?? ({
      provider: harness.modelSelection.provider,
      model: harness.modelSelection.model,
    }),
  })
  const verdict = await judge.decide({
    message,
    ...(context === undefined
      ? {}
      : { recent: context.split('\n').map((line) => line.trim()).filter((line) => line !== '') }),
    modes: modes.map((mode) => ({ id: mode.id, description: mode.description ?? '' })),
  })
  return {
    mode: verdict.mode,
    ...(verdict.reason === undefined ? {} : { reason: verdict.reason }),
    provider: verdict.provider,
    model: verdict.model,
    ms: verdict.ms,
    ...(verdict.usage === undefined ? {} : { usage: verdict.usage }),
  }
}

/** 按依赖顺序逐项释放，即使前一项失败也要让其余资源有机会关闭。 */
async function releaseHostResources(steps: readonly (() => unknown)[]): Promise<unknown[]> {
  const failures: unknown[] = []
  for (const release of steps) {
    try {
      await release()
    } catch (error) {
      failures.push(error)
    }
  }
  return failures
}

/**
 * 启动 Web host：组装 harness、挂载 API、服务单页。
 * @param options - 端口、目录、模型与会话选项。
 * @returns 地址与关闭函数。
 */
export async function startHostd(options: HostdOptions = {}): Promise<Hostd> {
  const cwd = options.cwd ?? process.cwd()
  // `--home` 是 base home；运行时数据根按 profile 名映射。
  const baseHome = options.home ?? resolveHarnessHome(process.env, cwd)
  const profileName = options.profile ?? DEFAULT_PROFILE_NAME
  const dataHome = profileDataHome(baseHome, profileName)
  // 宿主身份：对外公开自己的地址，供壳在连接/SSE 断开后重新发现（discovery 的在线入口）。
  const startedAt = Date.now()
  let publicUrl = ''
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
  const bootProfileRevision = (await readProfileSource(profileFile)).revision
  let resolvedProfile = await loadProfile(baseHome, profileName)
  for (const warning of resolvedProfile.warnings) process.stderr.write(`profile: ${warning}\n`)
  /**
   * 部署默认模型：`<home>/llm.json` 顶层的 `default`，provider 限定当前部署已挂载
   * 的内置 provider（未知 provider 在 harness 里进 warning 并被丢掉）。入口显式
   * route 缺席时它决定 route；`PUT /api/llm` 改它后这里随之刷新。
   */
  let deploymentDefault: LlmDeploymentDefault | undefined = (await loadProviderConfig(dataHome, {
    knownProviders: BUILTIN_PROVIDER_IDS,
  })).default
  /**
   * 读 profile 行算出的 route。
   * @param next - 要解析的 profile。
   * @returns profile 给出的 route；没有时为 undefined。
   */
  const profileRouteOf = (next: ResolvedProfile): HarnessOptions['route'] =>
    webHarnessOptions(next, baseOptions, {}, { cwd, home: dataHome }).route
  /** `/api/status`、`/api/models` 与每个会话展示用的路由：显式 > llm.json > profile > 内置缺省。 */
  let route: typeof DEFAULT_ROUTE = DEFAULT_ROUTE
  /**
   * 重新计算展示路由。
   *
   * `options.route` 是入口显式输入，最高；其次 `llm.json` 的部署默认模型；再是
   * profile 的 `route` 行；最后是 `createHarness` 内置缺省。
   * @param next - 当前生效的 profile。
   */
  const refreshRoute = (next: ResolvedProfile): void => {
    route = baseOptions.route ?? deploymentDefault ?? profileRouteOf(next) ?? DEFAULT_ROUTE
  }
  /**
   * 用一份解析后的 profile 刷新展示路由。
   *
   * 路由本身由 `webHarnessOptions()`（也就是 `resolveHarnessOptions()`）算，
   * 与每个会话真正传给 `createHarness` 的那份是同一套规则；部署默认模型在入口
   * 显式 route 缺席时插在 profile 之前。
   * @param next - 要生效的 profile。
   */
  const applyProfile = (next: ResolvedProfile): void => {
    resolvedProfile = next
    refreshRoute(next)
  }
  applyProfile(resolvedProfile)
  // home 写租约：hostd 独占 `<home>/home.lock`；TUI/CLI 的写前登记落在
  // `<home>/writers/`。第二个 hostd 或 A 升级冻结都以这里为准。它先于能力加载：
  // 能力包是 home 里的代码，单写者检查必须在导入它们之前完成。
  const homeLease: HomeLease = await openHomeLease({ home: dataHome })
  // 启动失败时按取得的逆序关闭写者，最后才允许另一个宿主接管 home。
  const startupWriters: Array<() => Promise<unknown>> = [() => homeLease.close()]
  try {
  /**
   * 能力激活的 record-first 事实：一个 home 一个单写者 daemon，事实全部落在
   * `<home>/records/capabilities.jsonl`；Web 宿主只承载传输层。
   *
   * 启动时 daemon 会把上一个进程残留的 preview 用 append 的 detach 事件结算掉；
   * 坏 record 或另一个 daemon 占着这个 home 都让启动直接失败。
   */
  let capabilityRuntime: CapabilityRuntime | undefined
  const capabilityDaemon = await createCapabilityDaemon({
    home: dataHome,
    identity: (capabilityId) => capabilityRuntime?.catalog
      .find((capability) => capability.manifest.id === capabilityId)?.packageHash,
  })
  startupWriters.unshift(() => capabilityDaemon.close())
  const builtinCapabilities = await loadBundledCapabilities()
  const runtime = await createCapabilityRuntime({
    root: join(dataHome, 'capabilities'),
    state: capabilityDaemon.states,
    harness: () => ({
      ctx: sessionHost.active.ctx,
      sessionId: sessionHost.active.sessionId,
      modelSelection: sessionHost.active.modelSelection,
    }),
    builtins: builtinCapabilities.capabilities,
  })
  capabilityRuntime = runtime
  const capabilityCatalog = runtime.catalog
  /**
   * 模型可发起动作的宿主事实：目录直接从能力清单派生，执行与参数校验都走同一个
   * capability runtime；这里不另存一份动作表。
   */
  const capabilityActionHost: ActionHost = {
    actions: () => capabilityCatalog.flatMap((capability) => capability.manifest.actions.map((action) => ({
      id: action.id,
      title: action.title,
      description: action.description,
      input: action.input,
      examples: action.examples,
      authority: action.authority,
      confirmation: action.confirmation,
      ...(action.confirmationMessage === undefined ? {} : { confirmationMessage: action.confirmationMessage }),
    }))),
    validateArgs: (input, args) => validateActionArgs(input, args),
    execute: async (recordId, actionId, args) => {
      // 模型是独立主体：只能执行 authority 含 model 且不需要确认的动作；这条
      // 判定由 capability runtime 的 invoke 再核一次，并且写的是 live 状态。
      const receipt = await runtime.invoke(actionId, args, 'model', recordId)
      if (receipt.status !== 'done') {
        throw new Error(receipt.error?.message ?? `动作回执状态是 ${receipt.status}`)
      }
      return {
        ...(receipt.receipt === undefined ? {} : { receipt: receipt.receipt }),
        ...(receipt.result === undefined ? {} : { result: receipt.result }),
        ...(receipt.stateVersion === undefined ? {} : { stateVersion: receipt.stateVersion }),
      }
    },
  }
  const build = async (
    target: { sessionId?: string; mode?: string; deferModeMeta?: boolean; takeOverFrom?: Harness },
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
    // 入口显式 route 缺席时把 llm.json 的部署默认模型折进显式层：它和 CLI 的
    // settings.json 默认同层。没有 default 时原样交给 profile 行与 createHarness 缺省。
    //
    // 但已存在的会话在会话头里记着自己选的模型，那一次选择比“部署默认”更具体：
    // 重建（换做法、恢复）时不能拿默认把它盖掉。否则换一次做法就把用户选的模型
    // 换成默认那一台——看起来像“换做法顺带换了模型”，实际是缺省顶掉了选择。
    // 所以只有新会话、或会话头里没记过模型时，才折入部署默认。
    const carried = target.sessionId === undefined
      ? undefined
      : await readSessionMeta(dataHome, target.sessionId).catch(() => undefined)
    const sessionOwnsModel = carried?.provider !== undefined && carried.model !== undefined
    const sourceRoute = source.route === undefined && deploymentDefault !== undefined && !sessionOwnsModel
      ? { ...source, route: deploymentDefault }
      : source
    const harnessOptions = webHarnessOptions(resolvedProfile, sourceRoute, target, { cwd, home: dataHome })
    const harness = await createHarness({
      ...harnessOptions,
      systemPrompt: [harnessOptions.systemPrompt, SELF_ITERATION_CONTEXT]
        .filter((part): part is string => typeof part === 'string' && part !== '')
        .join('\n\n'),
      approve,
      ...(target.deferModeMeta === true ? { deferModeMeta: true } : {}),
      ...(target.takeOverFrom === undefined ? {} : { takeOverFrom: target.takeOverFrom }),
    })
    for (const warning of harness.composeWarnings) process.stderr.write(`profile: ${warning}\n`)
    // 模型可发起的动作通道：目录由能力清单现读、进系统提示词；正文里的
    // `<action>` 块由 loop 拆出来交给它执行并留痕。
    mountAction(harness.ctx, { host: capabilityActionHost })
    if (process.env.HARNESS_SUPERVISOR_URL !== undefined && process.env.HARNESS_SUPERVISOR_URL !== '') {
      // 只有 supervisor 托管的 hostd 才向模型声明 self_modify；独立 hostd 没有
      // 控制面，不挂这个入口。挂载失败要可见，不静默吞掉。
      try {
        new SelfModifyTool(harness.ctx, {
          selection: {
            provider: harness.modelSelection.provider,
            model: harness.modelSelection.model,
          },
        })
      } catch (error) {
        process.stderr.write(`self_modify: failed to mount: ${error instanceof Error ? error.message : String(error)}\n`)
      }
    }
    sessionId = harness.sessionId
    return harness
  }
  const initial: Harness = await build({}, baseOptions)
  let profileStatus: ProfileStatus = await readProfileStatus(resolvedProfile)
  let activeProfileRevision = bootProfileRevision
  let profileEditing = false
  let mutationsInFlight = 0
  let sessionHost = new SessionHost({
    initial,
    create: async (target) => build(target),
  })

  /**
   * 应用新的部署默认模型：刷新 route，并把当前会话切到它。
   *
   * `PUT /api/llm` 改 `default` 后立即生效：`/api/models`、`/api/status` 与之后
   * 打开/重建的会话都按新值；入口没有显式 route 时当前会话也走
   * `selectModel()`（与用户手动切换同一条路径），下一条消息就用新模型。清除
   * `default` 只回落到入口/profile 缺省，不强行改写当前会话的选择。
   * @param next - 新的部署默认模型；undefined 表示清除。
   */
  const applyDeploymentDefault = async (next: LlmDeploymentDefault | undefined): Promise<void> => {
    deploymentDefault = next
    refreshRoute(resolvedProfile)
    if (next === undefined || baseOptions.route !== undefined) return
    const active = sessionHost.active
    if (
      active.modelSelection.provider === next.provider
      && active.modelSelection.model === next.model
    ) {
      return
    }
    try {
      await active.selectModel({ provider: next.provider, model: next.model })
    } catch (error) {
      throw new LlmConfigError(
        500,
        `default was saved but switching the current session failed: ${describeError(error)}`,
      )
    }
  }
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
  const reloadOnce = async (validate?: (candidate: Harness) => void, expectedRevision?: string): Promise<boolean> => {
    const blocker = sessionHost.profileReloadBlocker()
    if (closing || mutationsInFlight > 0 || blocker !== undefined) {
      noteReloadFailure('profile reload deferred', blocker ?? 'host is handling requests or closing')
      return false
    }
    let next: ResolvedProfile
    let nextRevision: string
    try {
      nextRevision = (await readProfileSource(profileFile)).revision
      if (expectedRevision !== undefined && nextRevision !== expectedRevision) throw new Error('Profile changed during configuration save')
      next = await loadProfile(baseHome, profileName)
      if ((await readProfileSource(profileFile)).revision !== nextRevision) throw new Error('Profile changed during reload')
    } catch (error) {
      noteReloadFailure('profile reload failed', error)
      return false
    }
    let nextStatus: ProfileStatus
    try {
      nextStatus = await readProfileStatus(next)
    } catch (error) {
      noteReloadFailure('profile reload failed', error)
      return false
    }
    if (closing || sessionHost.profileReloadBlocker() !== undefined) {
      noteReloadFailure('profile reload deferred', 'new work started while validating the Profile')
      return false
    }
    const previousProfile = resolvedProfile
    applyProfile(next)
    const previous = sessionHost
    const activeId = previous.sessionId
    // 重建要接同一个已打开的会话：写权由旧 harness 显式交接过来。两个写者各自从
    // 文件内容起编号会造出重复 seq，事后无法分辨谁对谁错。
    const previousHarness = activeId === undefined ? undefined : previous.get(activeId)
    let rebuilt: Harness
    try {
      rebuilt = await build(
        activeId === undefined
          ? {}
          : { sessionId: activeId, ...(previousHarness === undefined ? {} : { takeOverFrom: previousHarness }) },
      )
    } catch (error) {
      applyProfile(previousProfile)
      noteReloadFailure('harness rebuild failed', error)
      return false
    }
    let validationError: unknown
    try { validate?.(rebuilt) } catch (error) { validationError = error }
    if (closing || validationError !== undefined) {
      // 关闭发生在重建之后：写权已经交出去，必须先交回，否则旧 harness 剩下的
      // record 再也写不进这个会话。
      if (previousHarness !== undefined) {
        try {
          await rebuilt.ctx.sessionPersistence.handOver(activeId!, previousHarness.ctx.sessionPersistence)
        } catch (error) {
          noteReloadFailure('harness hand-back failed', error)
        }
      }
      await rebuilt.dispose()
      applyProfile(previousProfile)
      if (validationError !== undefined) noteReloadFailure('harness validation failed', validationError)
      return false
    }
    sessionHost = new SessionHost({ initial: rebuilt, create: async (target) => build(target) })
    profileStatus = nextStatus
    activeProfileRevision = nextRevision
    try {
      await previous.dispose()
    } catch (error) {
      noteReloadFailure('harness dispose failed', error)
    }
    return true
  }

  /**
   * 串行执行重载；重载期间再来的事件只记一个待办，结束后补跑一次。
   * @returns 本次重载（含补跑）完成后 resolve。
   */
  const reloadProfile = async (): Promise<void> => {
    if (closing || profileEditing) return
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
  const startProfileWatch = async (): Promise<(() => void) | undefined> => {
    const exists = await stat(profileFile).then((info) => info.isFile()).catch(() => false)
    return exists ? watchProfile(join(baseHome, 'profiles', profileName), () => { void reloadProfile() }) : undefined
  }
  let stopProfileWatch = await startProfileWatch()
  const authorized = (request: IncomingMessage): boolean => {
    // 跨站写请求由 host-api 在每条 /api/* 上判；这里只处理页面与 /api/profile，
    // 两者都是 GET，不再重复求值同一判据。
    if (auth === undefined) return true
    if (auth.check(request.headers.authorization)) return true
    const query = tokenFromUrl(request.url)
    return query !== undefined && auth.check(`Bearer ${query}`)
  }
  // 用户手势凭证只活在宿主内存里：一次性、重启失效；没有第二份状态。
  const gestureStore: GestureStore = createGestureStore()
  // 不带 pid 的壳（浏览器）靠心跳续命；超时没心跳的 holder 由宿主收敛。
  const holderSeen = new Map<string, number>()
  const api = createHarnessApi({
    harness: () => sessionHost.active,
    requireLoopbackHost: loopbackBind,
    authorize: authorized,
    readSessionPin: async (sessionId) => {
      const meta = await readSessionMeta(dataHome, sessionId)
      return meta.pinnedMode === undefined ? {} : { pinnedMode: meta.pinnedMode }
    },
    setSessionPin: async (sessionId, mode) => {
      const harness = sessionHost.get(sessionId)
      if (harness === undefined) throw new Error(`session "${sessionId}" is not open`)
      if (mode === null) {
        // 显式 undefined 让 header 合并时删掉这个键；pinnedMode 因此被清空。
        // header 改写走持有写权的那一个实例：会话文件同一时刻只有一个写者。
        await harness.ctx.sessionPersistence.updateMeta(sessionId, { pinnedMode: undefined })
        return {}
      }
      if (mode !== harness.mode.id) {
        // 固定一个不是当前方式的模式等于切换方式，必须走 POST /api/session/mode。
        throw new Error(
          `pinning "${mode}" is a mode switch; POST /api/session/mode with {"mode":"${mode}"} instead`,
        )
      }
      await harness.ctx.sessionPersistence.updateMeta(sessionId, { pinnedMode: mode })
      return { pinnedMode: mode }
    },
    listSessions: async () => {
      const rows = await listSessions(dataHome)
      // 会话列表行来自 SessionSummary，它不带模式策略；这些字段在会话头里，逐条补上。
      return await Promise.all(rows.map(async (row) => {
        const meta = await readSessionMeta(dataHome, row.id).catch(() => undefined)
        return {
          ...row,
          ...(meta?.mode === undefined ? {} : { mode: meta.mode }),
          ...(meta?.pinnedMode === undefined ? {} : { pinnedMode: meta.pinnedMode }),
        }
      }))
    },
    listModes: async () => {
      const modes = await loadModes(dataHome)
      const harness = sessionHost.active
      // 有同名文件就是磁盘定义（builtin=false）；否则是内置模式。
      // routable 来自这个 harness 的运行时能力检查：挂不上工具面时 react 不在候选集里。
      return await Promise.all(modes.map(async (mode) => ({
        id: mode.id,
        ...(mode.description === undefined ? {} : { description: mode.description }),
        builtin: !(await stat(modeFile(dataHome, mode.id)).then((info) => info.isFile()).catch(() => false)),
        routable: canMountMode(harness, mode),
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
    recordView: async (name, sessionId, args) => {
      const open = sessionHost.get(sessionId)
      const owner = open ?? sessionHost.active
      // 视图实现归插件；这里只从当前 harness 的注册表取，宿主不认识具体视图名。
      const registry = (owner.ctx as unknown as {
        recordViews?: {
          has(view: string): boolean
          run(view: string, events: readonly unknown[], request: { sessionId: string; args: Readonly<Record<string, string>> }): Promise<unknown>
        }
      }).recordViews
      if (registry === undefined || !registry.has(name)) return undefined
      let events: readonly unknown[]
      if (open !== undefined) {
        events = open.record.events()
      } else {
        try {
          events = await readSessionEvents(dataHome, sessionId)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
          throw error
        }
      }
      return await registry.run(name, events, { sessionId, args })
    },
    recordAction: async (name, sessionId, args, signal) => {
      const open = sessionHost.get(sessionId)
      const owner = open ?? sessionHost.active
      const registry = (owner.ctx as unknown as {
        recordActions?: {
          has(action: string): boolean
          run(action: string, events: readonly unknown[], request: { sessionId: string; args: unknown; signal: AbortSignal }): Promise<unknown>
        }
      }).recordActions
      if (registry === undefined || !registry.has(name)) return undefined
      let events: readonly unknown[]
      if (open !== undefined) events = open.record.events()
      else {
        try {
          events = await readSessionEvents(dataHome, sessionId)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
          throw error
        }
      }
      return await registry.run(name, events, { sessionId, args, signal })
    },
    searchSessions: async (query, options) => await searchSessions(dataHome, query, options),
    switchSession: async (target) => {
      const next = await sessionHost.switch(target)
      return { sessionId: next.sessionId }
    },
    switchMode: async (sessionId, mode, switchOptions) => {
      // 两阶段提交：staging harness 建好后才原子写 mode/pin 元数据，再激活并释放旧
      // harness；commit 失败时 staging 被释放，旧会话仍可用。
      const next = await sessionHost.switchMode(sessionId, mode, {
        onDisposeError: (error) => {
          process.stderr.write(`mode switch: old harness dispose failed for ${sessionId}: ${error instanceof Error ? error.message : String(error)}\n`)
        },
        commit: async (staged) => {
          // 只有用户显式换方式才写 pin（“我定的方式”）；路由器自动切不写。
          // mode 与 pin 在同一次 header 合并里落盘，重载后不会只生效一半。
          // 写的是 staging：写权在阶段 1 已经交到它手里，旧 harness 此刻不再持有。
          await staged.ctx.sessionPersistence.updateMeta(sessionId, {
            mode: staged.mode.id,
            ...(switchOptions.pin ? { pinnedMode: staged.mode.id } : {}),
          })
        },
      })
      // 响应里的 pin 以会话头为准：`/api/session` 读的是同一个来源，两个入口
      // （mode 带 pin / `/api/session/pin`）因此不会各说一套。同模式 pin 也走这里。
      const meta = await readSessionMeta(dataHome, sessionId)
      return {
        sessionId: next.sessionId,
        mode: next.mode.id,
        ...(meta.pinnedMode === undefined ? {} : { pinnedMode: meta.pinnedMode }),
      }
    },
    routeMode: async (sessionId, message, context) => {
      const harness = sessionHost.get(sessionId)
      if (harness === undefined) throw new Error(`session "${sessionId}" is not open`)
      // 用户亲手固定过做法就不再判：那是他明的选择，判一次只会把它改掉。
      // 没有判定，因此这一轮也不留判定行。
      const meta = await readSessionMeta(dataHome, sessionId)
      if (meta.pinnedMode !== undefined) return undefined
      return await judgeModeIntent(harness, dataHome, message, context)
    },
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
        // record 被删掉，它上面的 conversation 激活必须跟着结算（retire 事件）。
        await capabilityDaemon.retireRecord(row.id, 'record-deleted')
        try {
          await unlink(join(dataHome, 'sessions', `${row.id}.jsonl`))
          removed += 1
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
      }
      return { removed, sessionId: fresh.sessionId }
    },
    forkSession: async (input) => {
      const forked = await forkSession(dataHome, input.sessionId, {
        ...(input.atSeq === undefined ? {} : { atSeq: input.atSeq }),
      })
      // 新的 record 继承来源 record 上正在生效的 conversation 激活（append 事件）。
      await capabilityDaemon.inheritRecord(input.sessionId, forked)
      return forked
    },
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
        ...(context === undefined ? {} : { context }),
      }
    },
    models: async () => {
      const llm = sessionHost.active.ctx.llm
      // 每次请求都向端点发现：目录没有静态来源，响应里的 models 是这次刷新的缓存。
      const failures = await refreshProviderCatalogs(llm)
      const providers = llm.listProviders().map((provider) => {
        const catalogError = provider.catalogError ?? failures.get(provider.id)
        return {
          id: provider.id,
          ...(provider.label === undefined ? {} : { label: provider.label }),
          configured: provider.configured,
          ...(provider.error === undefined ? {} : { error: provider.error }),
          models: providerModelsOf(provider.models),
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
    readLlmConfig: () => llmConfigSnapshot({
      llm: sessionHost.active.ctx.llm,
      home: dataHome,
      selection: sessionHost.active.modelSelection,
      refresh: true,
    }),
    saveLlmConfig: (update) => saveLlmConfig({
      llm: sessionHost.active.ctx.llm,
      home: dataHome,
      readSelection: () => sessionHost.active.modelSelection,
      applyDefault: applyDeploymentDefault,
      update,
    }),
    usage: () => usageOf(sessionHost.active.record.events(), dataHome, sessionHost.active.sessionId),
    // 斜杠命令：清单给输入框的 `/` 菜单，展开在消息入口做一次（host-api 统一调）。
    // 两者都每次现读 `<home>/commands`：往里放一个 md 立刻生效，不用重启进程。
    commands: async () => ({ schemaVersion: 1, commands: await listCommandSummaries(dataHome) }),
    expandSlashCommand: (text) => expandSlashText(dataHome, text),
    // 灵感集：落 <home>/notes/ideas.jsonl，插件经 /api/notes 读写；宿主只注入能力。
    readNotes: () => readNotes(dataHome),
    addNote: (text) => addNote(dataHome, text),
    tree: (path) => listDirectory(cwd, path),
    file: (path) => readTextFile(cwd, path),
  })

  /**
   * 发一个 JSON 响应。
   * @param response - 响应。
   * @param status - HTTP 状态。
   * @param payload - JSON 体。
   */
  const sendJson = (response: ServerResponse, status: number, payload: unknown): void => {
    const body = Buffer.from(JSON.stringify(payload), 'utf8')
    response.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': body.byteLength,
      'cache-control': 'no-store',
    })
    response.end(body)
  }

  /**
   * 读 JSON 请求体；空体当空对象，坏 JSON 明确失败。
   * @param request - 请求。
   * @returns 请求体对象。
   */
  const readJsonBody = async (request: IncomingMessage): Promise<Record<string, unknown>> => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
    const text = Buffer.concat(chunks).toString('utf8')
    if (text.trim() === '') return {}
    let value: unknown
    try {
      value = JSON.parse(text)
    } catch (error) {
      throw new CapabilityHostError('invalid-request', `body is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new CapabilityHostError('invalid-request', 'body must be a JSON object')
    }
    return value as Record<string, unknown>
  }

  /**
   * 取必填字符串字段。
   * @param body - 请求体。
   * @param key - 字段名。
   * @returns 字段值。
   */
  /**
   * 取必填数字字段。
   * @param body - 请求体。
   * @param key - 字段名。
   * @returns 字段值。
   */
  const requiredNumber = (body: Record<string, unknown>, key: string): number => {
    const value = body[key]
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new LeaseError('invalid-lease', `${key} must be a finite number`)
    }
    return value
  }

  const requiredString = (body: Record<string, unknown>, key: string): string => {
    const value = body[key]
    if (typeof value !== 'string' || value === '') {
      throw new CapabilityHostError('invalid-request', `${key} must be a non-empty string`)
    }
    return value
  }

  /**
   * 把 home 写租约错误码映射成 HTTP 状态。
   * @param code - 租约错误码。
   * @returns HTTP 状态。
   */
  const leaseStatusOf = (code: string): number => {
    if (code === 'writer-unknown') return 404
    if (code === 'invalid-lease') return 400
    return 409
  }

  /**
   * 把 host 错误码映射成 HTTP 状态：未知→404、请求形状→400、权限→403，其余冲突→409。
   * @param code - host 错误码。
   * @returns HTTP 状态。
   */
  const capabilityStatusOf = (code: string): number => {
    if (code === 'unknown-capability' || code === 'unknown-activation' || code === 'record-not-found') return 404
    if (code === 'invalid-request') return 400
    if (code === 'keep-requires-user' || code === 'keep-requires-explicit-consent') return 403
    // 手势凭证是授权事实：缺失/过期/绑定不符都按未授权拒绝。
    if (code.startsWith('gesture-')) return 403
    if (code === 'daemon-unavailable') return 503
    return 409
  }

  /** 浏览器壳的 holder 心跳超时：45 秒没有心跳就算壳已经离线。 */
  const HOLDER_SILENT_MS = 45_000

  /**
   * 结算已经消失的壳留下的 preview。
   *
   * 两种壳有两种事实来源：`kind:pid` 形式的 holder（TUI）用本机 pid 存活判断；
   * 不带 pid 的 holder（浏览器/studio）用心跳，超时即收敛。判定权在宿主，壳不
   * 需要自己报告死亡。
   * @returns 本次结算掉的 holder 数。
   */
  const reapDeadHolders = async (): Promise<number> => {
    const state = await capabilityDaemon.state()
    let reaped = 0
    for (const holderId of state.attached) {
      const match = /^(.+):(\d+)$/.exec(holderId)
      if (match !== null) {
        const pid = Number(match[2])
        let alive = true
        try {
          process.kill(pid, 0)
        } catch (error) {
          alive = (error as NodeJS.ErrnoException).code === 'EPERM'
        }
        if (alive) continue
        await capabilityDaemon.detach({ holderId, reason: 'holder-gone' })
        reaped += 1
        continue
      }
      const seen = holderSeen.get(holderId)
      if (seen === undefined) {
        // 第一次见到（例如宿主重启后壳还没发心跳）从现在开始计时，不立刻判死。
        holderSeen.set(holderId, Date.now())
        continue
      }
      if (Date.now() - seen <= HOLDER_SILENT_MS) continue
      await capabilityDaemon.detach({ holderId, reason: 'holder-silent' })
      holderSeen.delete(holderId)
      reaped += 1
    }
    return reaped
  }

  /**
   * 判断 conversation target（record id）是否真的存在。
   * @param target - record id。
   * @returns 存在时为 true。
   */
  const recordExists = async (target: string): Promise<boolean> => {
    if (target === sessionHost.active.sessionId) return true
    return await stat(sessionFile(dataHome, target)).then((info) => info.isFile()).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw error
    })
  }

  /**
   * 能力状态快照：record 里 fold 出的租约、结算结果，以及壳要呈现的能力清单。
   * @param recordId - 只列这个 record 上的 conversation 激活；省略时列全部。
   * @returns 快照。
   */
  const capabilityState = async (recordId?: string): Promise<Record<string, unknown>> => {
    await reapDeadHolders()
    const state = await capabilityDaemon.state()
    /**
     * 一个激活是否属于要呈现的范围。
     * @param entry - 带 scope/target 的事实。
     * @returns 属于当前 record（或不是 conversation 范围）时为 true。
     */
    const visible = (entry: { readonly scope: string; readonly target: string }): boolean => recordId === undefined
      || entry.scope !== 'conversation'
      || entry.target === recordId
    return {
      ...state,
      active: state.active.filter(visible),
      previews: state.previews.filter(visible),
      settlements: state.settlements.filter(visible),
      expired: state.expired.filter(visible),
      warnings: [...builtinCapabilities.warnings, ...runtime.warnings],
      catalog: capabilityCatalog.map((capability) => ({
        id: capability.manifest.id,
        packageHash: capability.packageHash,
        title: capability.manifest.title,
        description: capability.manifest.description,
        actions: capability.manifest.actions.map((action) => ({
          id: action.id,
          title: action.title,
          description: action.description,
          input: action.input,
          confirmation: action.confirmation,
          effects: action.effects,
          ...(action.projection === undefined ? {} : { projection: action.projection }),
        })),
        surfaces: capability.manifest.surfaces ?? [],
      })),
    }
  }

  /**
   * 从 query 里取激活过滤条件。
   * @param url - 请求 URL。
   * @returns 过滤条件。
   */
  const activationFilterOf = (url: string): Record<string, string> => {
    const query = new URL(url, 'http://localhost').searchParams
    const filter: Record<string, string> = {}
    for (const key of ['scope', 'target', 'capabilityId']) {
      const value = query.get(key)
      if (value !== null && value !== '') filter[key] = value
    }
    return filter
  }

  /**
   * 能力激活的 HTTP 传输层：只把请求翻成 daemon 调用，语义全在 capability-runtime。
   *
   * 写请求沿用与 `/api/*` 同一套判据：跨站拒绝、token 鉴权；错误带上 host 的
   * 错误码，壳据此显示原因，不吞成 200。所有壳连的是同一个 daemon，看到的是
   * 同一条 record。
   *
   * @param request - 请求。
   * @param response - 响应。
   * @param pathname - 已解码的路径。
   */
  const handleCapability = async (
    request: IncomingMessage,
    response: ServerResponse,
    pathname: string,
  ): Promise<void> => {
    if (isStateChangingMethod(request.method) && !isSameOriginRequest(request)) {
      sendJson(response, 403, { error: { code: 'cross-site', message: 'cross-site request rejected' } })
      return
    }
    if (!authorized(request)) {
      sendJson(response, 401, { error: { code: 'unauthorized', message: 'unauthorized' } })
      return
    }
    const method = request.method ?? 'GET'
    try {
      if (pathname === `${CAPABILITY_PREFIX}state`) {
        if (method !== 'GET') {
          sendJson(response, 405, { error: { code: 'method-not-allowed', message: 'state is GET' } })
          return
        }
        const recordId = new URL(request.url ?? '/', 'http://localhost').searchParams.get('recordId')
        sendJson(response, 200, await capabilityState(recordId === null || recordId === '' ? undefined : recordId))
        return
      }
      if (pathname === `${CAPABILITY_PREFIX}events`) {
        if (method !== 'GET') {
          sendJson(response, 405, { error: { code: 'method-not-allowed', message: 'events is GET' } })
          return
        }
        // SSE：先告诉壳当前 seq，之后逐条推 record 事件；断线由壳自己重连。
        response.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store',
          connection: 'keep-alive',
        })
        response.write(`event: hello\ndata: ${JSON.stringify({ type: 'hello', seq: capabilityDaemon.log.events().length, time: Date.now() })}\n\n`)
        const unsubscribe = capabilityDaemon.onEvent((event) => {
          response.write(`data: ${JSON.stringify(event)}\n\n`)
        })
        request.on('close', () => {
          unsubscribe()
          response.end()
        })
        return
      }
      if (pathname === `${CAPABILITY_PREFIX}history`) {
        if (method !== 'GET') {
          sendJson(response, 405, { error: { code: 'method-not-allowed', message: 'history is GET' } })
          return
        }
        sendJson(response, 200, { history: await capabilityDaemon.history() })
        return
      }
      if (pathname === `${CAPABILITY_PREFIX}settlements`) {
        if (method !== 'GET') {
          sendJson(response, 405, { error: { code: 'method-not-allowed', message: 'settlements is GET' } })
          return
        }
        sendJson(response, 200, { settlements: await capabilityDaemon.settlements() })
        return
      }
      if (pathname === `${CAPABILITY_PREFIX}actions`) {
        if (method !== 'GET') {
          sendJson(response, 405, { error: { code: 'method-not-allowed', message: 'actions is GET' } })
          return
        }
        sendJson(response, 200, { actions: foldCapabilityEvents(capabilityDaemon.log.events()).actions })
        return
      }
      if (pathname === `${CAPABILITY_PREFIX}expired`) {
        sendJson(response, 200, { expired: await capabilityDaemon.expired() })
        return
      }
      if (pathname === `${CAPABILITY_PREFIX}active`) {
        sendJson(response, 200, { active: await capabilityDaemon.active(activationFilterOf(request.url ?? '/')) })
        return
      }
      if (pathname === `${CAPABILITY_PREFIX}previews`) {
        sendJson(response, 200, { previews: await capabilityDaemon.previews(activationFilterOf(request.url ?? '/')) })
        return
      }
      if (pathname.startsWith(`${CAPABILITY_PREFIX}activation/`)) {
        const id = decodeURIComponent(pathname.slice(`${CAPABILITY_PREFIX}activation/`.length))
        sendJson(response, 200, { activation: await capabilityDaemon.get(id) })
        return
      }
      if (pathname === `${CAPABILITY_PREFIX}sweep`) {
        sendJson(response, 200, { settlements: await capabilityDaemon.sweep() })
        return
      }
      if (pathname === `${CAPABILITY_PREFIX}attach`) {
        const body = await readJsonBody(request)
        const holderId = requiredString(body, 'holderId')
        await reapDeadHolders()
        const attached = await capabilityDaemon.attach({ holderId })
        holderSeen.set(holderId, Date.now())
        sendJson(response, 200, attached)
        return
      }
      if (pathname === `${CAPABILITY_PREFIX}detach`) {
        const body = await readJsonBody(request)
        const holderId = requiredString(body, 'holderId')
        const detached = await capabilityDaemon.detach({
          holderId,
          ...(typeof body.reason === 'string' && body.reason !== '' ? { reason: body.reason } : {}),
        })
        holderSeen.delete(holderId)
        sendJson(response, 200, detached)
        return
      }
      if (pathname === `${CAPABILITY_PREFIX}heartbeat`) {
        const body = await readJsonBody(request)
        const holderId = requiredString(body, 'holderId')
        const attached = (await capabilityDaemon.state()).attached.includes(holderId)
        if (!attached) {
          throw new CapabilityHostError('holder-not-attached', `holder ${holderId} is not attached`)
        }
        holderSeen.set(holderId, Date.now())
        sendJson(response, 200, { holderId, serverTime: Date.now() })
        return
      }
      if (pathname === `${CAPABILITY_PREFIX}preview`) {
        const body = await readJsonBody(request)
        const scope = body.scope
        if (scope !== 'conversation' && scope !== 'home' && scope !== 'application') {
          throw new CapabilityHostError('invalid-request', 'scope must be conversation, home or application')
        }
        const createdBy = body.createdBy
        if (createdBy !== 'user' && createdBy !== 'agent') {
          throw new CapabilityHostError('invalid-request', 'createdBy must be user or agent')
        }
        const target = requiredString(body, 'target')
        if (scope === 'conversation' && !await recordExists(target)) {
          throw new CapabilityHostError('record-not-found', `conversation target ${target} is not an existing record`)
        }
        const activation = await capabilityDaemon.preview({
          capabilityId: requiredString(body, 'capabilityId'),
          holderId: requiredString(body, 'holderId'),
          scope,
          target,
          createdBy,
          ...(typeof body.leaseMs === 'number' ? { leaseMs: body.leaseMs } : {}),
        })
        sendJson(response, 200, { activation })
        return
      }
      if (pathname === `${CAPABILITY_PREFIX}gesture`) {
        const body = await readJsonBody(request)
        const kind = body.kind
        if (kind !== 'keep' && kind !== 'confirm') {
          throw new CapabilityHostError('invalid-request', 'gesture kind must be keep or confirm')
        }
        // 手势不接受调用方自报的 actor：谁的用户动作由宿主签发时决定，body 不能生成
        // 或替代凭证。
        if (body.actor !== undefined) {
          throw new CapabilityHostError('invalid-request', 'gesture requests do not take an actor; the host signs user gestures')
        }
        const recordId = requiredString(body, 'recordId')
        const activationId = requiredString(body, 'activationId')
        if (!await recordExists(recordId)) {
          throw new CapabilityHostError('record-not-found', `gesture record ${recordId} is not an existing record`)
        }
        const activation = await capabilityDaemon.get(activationId)
        if (activation === undefined) {
          throw new CapabilityHostError('unknown-activation', `activation ${activationId} not found`)
        }
        if (activation.status === 'inactive') {
          throw new CapabilityHostError('activation-inactive', `activation ${activationId} is ${activation.status}`)
        }
        if (activation.scope === 'conversation' && activation.target !== recordId) {
          throw new CapabilityHostError(
            'gesture-record-mismatch',
            `activation ${activationId} belongs to record ${activation.target}, not ${recordId}`,
          )
        }
        if (kind === 'keep') {
          if (activation.status !== 'preview') {
            throw new CapabilityHostError('keep-not-preview', `activation ${activationId} is ${activation.status}, not a live preview`)
          }
          const token = gestureStore.issue({ kind: 'keep', actor: 'user', recordId, activationId })
          sendJson(response, 200, {
            gesture: {
              token: token.token,
              kind: token.kind,
              recordId: token.recordId,
              activationId: token.activationId,
              issuedAt: token.issuedAt,
              expiresAt: token.expiresAt,
            },
          })
          return
        }
        // confirm 手势必须钉住一次 pending 确认：动作、参数哈希与激活都要和运行时
        // 签发的那一次一致，否则签出来的凭证没有意义。
        const actionId = requiredString(body, 'actionId')
        const promptToken = requiredString(body, 'promptToken')
        const args = typeof body.args === 'object' && body.args !== null && !Array.isArray(body.args)
          ? body.args as Record<string, unknown>
          : {}
        const provider = capabilityCatalog
          .find((capability) => capability.manifest.actions.some((action) => action.id === actionId))
        if (provider === undefined || provider.manifest.id !== activation.capabilityId) {
          throw new CapabilityHostError(
            'activation-capability-mismatch',
            `activation ${activationId} belongs to ${activation.capabilityId}, not the capability that provides ${actionId}`,
          )
        }
        const action = provider.manifest.actions.find((entry) => entry.id === actionId)
        if (action === undefined || action.confirmation === 'none') {
          throw new CapabilityHostError('invalid-request', `${actionId} does not need a confirmation gesture`)
        }
        const pending = await capabilityRuntime.describeConfirmation(promptToken)
        if (pending === undefined) {
          throw new CapabilityHostError('gesture-invalid', 'that pending confirmation is unknown or expired')
        }
        if (pending.activationId !== undefined && pending.activationId !== activationId) {
          throw new CapabilityHostError(
            'gesture-activation-mismatch',
            'the pending confirmation belongs to a different activation',
          )
        }
        if (pending.actionId !== actionId) {
          throw new CapabilityHostError('gesture-action-mismatch', 'the pending confirmation is for a different action')
        }
        const argsHash = argsHashOf(args)
        if (pending.argsHash !== argsHash) {
          throw new CapabilityHostError('gesture-args-mismatch', 'the pending confirmation was requested with different arguments')
        }
        const token = gestureStore.issue({
          kind: 'confirm',
          actor: 'user',
          recordId,
          activationId,
          actionId,
          argsHash,
          promptToken,
        })
        sendJson(response, 200, {
          gesture: {
            token: token.token,
            kind: token.kind,
            recordId: token.recordId,
            activationId: token.activationId,
            actionId: token.actionId,
            argsHash: token.argsHash,
            issuedAt: token.issuedAt,
            expiresAt: token.expiresAt,
          },
        })
        return
      }
      if (pathname === `${CAPABILITY_PREFIX}keep`) {
        const body = await readJsonBody(request)
        const id = requiredString(body, 'id')
        const gestureToken = typeof body.token === 'string' ? body.token : ''
        if (gestureToken === '') {
          throw new CapabilityHostError(
            'gesture-required',
            'keeping a preview needs a user gesture token issued by the host (POST /api/capability/gesture)',
          )
        }
        // keep 的主体只来自 token 验签结果：body 的 actor/origin 一律不读。
        const gesture = gestureStore.consume(gestureToken, { kind: 'keep', activationId: id })
        const activation = await capabilityDaemon.keep({ id, actor: gesture.actor, origin: 'explicit' })
        sendJson(response, 200, { activation })
        return
      }
      if (pathname === `${CAPABILITY_PREFIX}cancel`) {
        const body = await readJsonBody(request)
        const actor = body.actor === 'agent' ? 'agent' : 'user'
        const activation = await capabilityDaemon.cancel({
          id: requiredString(body, 'id'),
          actor,
          ...(typeof body.reason === 'string' && body.reason !== '' ? { reason: body.reason } : {}),
        })
        sendJson(response, 200, { activation })
        return
      }
      if (pathname === `${CAPABILITY_PREFIX}invoke`) {
        const body = await readJsonBody(request)
        const activationId = requiredString(body, 'activationId')
        const actionId = requiredString(body, 'actionId')
        const args = typeof body.args === 'object' && body.args !== null && !Array.isArray(body.args)
          ? body.args as Record<string, unknown>
          : {}
        const activation = await capabilityDaemon.get(activationId)
        if (activation === undefined) {
          throw new CapabilityHostError('unknown-activation', `activation ${activationId} not found`)
        }
        if (activation.status === 'inactive') {
          throw new CapabilityHostError('activation-inactive', `activation ${activationId} is ${activation.status}`)
        }
        const provider = capabilityCatalog
          .find((capability) => capability.manifest.actions.some((action) => action.id === actionId))
        if (provider === undefined) {
          throw new CapabilityHostError('unknown-capability', `no capability provides ${actionId}`)
        }
        if (provider.manifest.id !== activation.capabilityId) {
          throw new CapabilityHostError(
            'activation-capability-mismatch',
            `activation ${activationId} belongs to ${activation.capabilityId}, not ${provider.manifest.id}`,
          )
        }
        if (activation.scope === 'conversation' && activation.target !== sessionHost.active.sessionId) {
          throw new CapabilityHostError(
            'activation-scope-mismatch',
            `activation ${activationId} belongs to conversation ${activation.target}`,
          )
        }
        const sessionId = activation.scope === 'conversation' ? activation.target : sessionHost.active.sessionId
        const receipt = await capabilityRuntime.invoke(actionId, args, 'user', sessionId, undefined, {
          activationId: activation.id,
          ...(activation.status === 'preview'
            ? { preview: true, stateNamespace: activation.stateNamespace }
            : {}),
        })
        // 动作本身也是 record 事实：回执状态、错误与状态版本都写进同一条 record。
        await capabilityDaemon.recordAction({
          activationId: activation.id,
          capabilityId: provider.manifest.id,
          actionId,
          status: receipt.status,
          ...(receipt.receipt === undefined ? {} : { receipt: receipt.receipt }),
          ...(receipt.stateVersion === undefined ? {} : { stateVersion: receipt.stateVersion }),
          ...(receipt.error === undefined ? {} : { error: receipt.error.code }),
        })
        sendJson(response, 200, { receipt })
        return
      }
      if (pathname === `${CAPABILITY_PREFIX}confirm`) {
        const body = await readJsonBody(request)
        const gestureToken = typeof body.token === 'string' ? body.token : ''
        if (gestureToken === '') {
          throw new CapabilityHostError('gesture-required', 'confirming an action needs a user gesture token')
        }
        const claimedActivation = typeof body.activationId === 'string' && body.activationId !== ''
          ? body.activationId
          : undefined
        // 一次手势只能确认它被签出去的那一次动作：A 的 token 配 B 的激活必须失败。
        const gesture = gestureStore.consume(gestureToken, {
          kind: 'confirm',
          ...(claimedActivation === undefined ? {} : { activationId: claimedActivation }),
        })
        if (gesture.promptToken === undefined || gesture.actionId === undefined || gesture.argsHash === undefined) {
          throw new CapabilityHostError('gesture-invalid', 'this confirmation gesture is not bound to a pending action')
        }
        const pending = await capabilityRuntime.describeConfirmation(gesture.promptToken)
        if (pending === undefined) {
          throw new CapabilityHostError('gesture-invalid', 'that pending confirmation is unknown or expired')
        }
        if (pending.activationId !== gesture.activationId) {
          throw new CapabilityHostError('gesture-activation-mismatch', 'the pending confirmation belongs to a different activation')
        }
        if (pending.actionId !== gesture.actionId || pending.argsHash !== gesture.argsHash) {
          throw new CapabilityHostError('gesture-confirmation-mismatch', 'the pending confirmation no longer matches this gesture')
        }
        const receipt = await capabilityRuntime.confirm(gesture.promptToken, 'user', async (context) => {
          if (context.activationId !== gesture.activationId) return false
          const activation = await capabilityDaemon.get(context.activationId)
          return activation !== undefined && activation.status !== 'inactive'
        })
        if (receipt.status === 'done' && receipt.actionId !== undefined) {
          const provider = capabilityCatalog
            .find((capability) => capability.manifest.actions.some((action) => action.id === receipt.actionId))
          await capabilityDaemon.recordAction({
            activationId: gesture.activationId,
            capabilityId: provider?.manifest.id ?? '',
            actionId: receipt.actionId,
            status: receipt.status,
            ...(receipt.receipt === undefined ? {} : { receipt: receipt.receipt }),
            ...(receipt.stateVersion === undefined ? {} : { stateVersion: receipt.stateVersion }),
          })
        }
        sendJson(response, 200, { receipt })
        return
      }
      sendJson(response, 404, { error: { code: 'unknown-route', message: `no capability route for ${pathname}` } })
    } catch (error) {
      if (error instanceof CapabilityHostError) {
        sendJson(response, capabilityStatusOf(error.code), { error: { code: error.code, message: error.message } })
        return
      }
      throw error
    }
  }

  const uiPlugins = join(dataHome, UI_PLUGINS_DIRNAME)
  const uiPluginEvents = createUiPluginEvents(uiPlugins)

  /** Real profile management endpoint, gated independently from GET profile diagnostics. */
  const handleProfileEditor = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    if (!authorized(request)) { sendJson(response, 401, {error:'unauthorized'}); return }
    if (isStateChangingMethod(request.method) && !isSameOriginRequest(request)) { sendJson(response, 403, {error:'cross-site request rejected'}); return }
    const editorSnapshot = async () => ({
      ...await profileEditorSnapshot(resolvedProfile, await readProfileSource(profileFile), activeProfileRevision),
      warnings: profileStatus.warnings,
    })
    if (request.method === 'GET') {
      sendJson(response, 200, await editorSnapshot()); return
    }
    if (request.method !== 'POST' && request.method !== 'PUT') { sendJson(response, 405, {error:'method not allowed'}); return }
    const gate = homeLease.state()
    if (gate.frozen || gate.freezing || closing) { sendJson(response, 409, {error:'host is frozen, draining, or closing'}); return }
    if (profileEditing || reloading || mutationsInFlight > 0 || sessionHost.profileReloadBlocker() !== undefined) { sendJson(response, 409, {error:'Finish running work before editing this Profile'}); return }
    // The write gate is taken before reading the body (avoids concurrent session/chat requests).
    profileEditing = true
    try {
      const chunks: Buffer[] = []; let size = 0
      for await (const chunk of request) {
        const bytes = Buffer.from(chunk); size += bytes.byteLength
        if (size > 64*1024) { sendJson(response,413,{error:'Profile edit body too large'}); return }
        chunks.push(bytes)
      }
      let body: Record<string,unknown>
      try { const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); if(!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('body must be an object'); body=parsed } catch (error) { sendJson(response,400,{error:describeError(error)}); return }
      if (body.action === 'reload' && request.method === 'PUT') {
        if (body.confirm !== true) { sendJson(response,400,{error:'Confirm rebuilding the runtime'}); return }
        const ok=await reloadOnce()
        if(!ok) {sendJson(response,409,{error:profileStatus.warnings.at(-1)??'Profile reload failed'});return}
        sendJson(response,200,await editorSnapshot());return
      }
      const source=await readProfileSource(profileFile)
      let plan: Awaited<ReturnType<typeof planProfileEdit>>
      try { plan=await planProfileEdit(resolvedProfile,source,activeProfileRevision,body) } catch(error) {sendJson(response,400,{error:describeError(error)});return}
      if(request.method==='POST') {sendJson(response,200,{revision:plan.revision,row:plan.row,before:plan.before,after:plan.after});return}
      if(body.confirm!==true) {sendJson(response,400,{error:'Confirm the preview before applying'});return}
      if(sessionHost.profileReloadBlocker()!==undefined || homeLease.state().frozen || homeLease.state().freezing || (await readProfileSource(profileFile)).revision!==plan.revision) {sendJson(response,409,{error:'Profile or runtime changed; reload and retry'});return}
      stopProfileWatch?.();stopProfileWatch=undefined
      try {
        const loadedPlugins = sessionHost.active.ctx.pluginHost?.list().filter(info=>info.status==='loaded').map(info=>info.name)??[]
        await writeFileAtomic(profileFile,plan.text,{permissions:0o600})
        const writtenRevision=createHash('sha256').update(plan.text).digest('hex')
        const ok=await reloadOnce(candidate=>{
          const broken=loadedPlugins.find(name=>candidate.ctx.pluginHost?.list().find(info=>info.name===name)?.status!=='loaded')
          if (broken!==undefined) throw new Error(`Previously loaded plugin "${broken}" did not reload`)
        },writtenRevision)
        if(!ok) {
          const same=(await readProfileSource(profileFile)).revision===writtenRevision
          if(same) {
            if(plan.previous!==undefined) await writeFileAtomic(profileFile,plan.previous,{permissions:0o600})
            else await unlink(profileFile)
          }
          sendJson(response,409,{error:(profileStatus.warnings.at(-1)??'Profile reload failed')+(same?'; previous file restored':'; external file changed, not overwritten')});return
        }
        sendJson(response,200,await editorSnapshot())
      } finally { if (!closing) stopProfileWatch=await startProfileWatch() }
    } finally {profileEditing=false}
  }

  /** Schema-declared plugin configuration uses the same exclusive rebuild gate as Profile edits. */
  const handlePluginConfiguration = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    if (!authorized(request)) { sendJson(response,401,{error:'unauthorized'});return }
    if (isStateChangingMethod(request.method)&&!isSameOriginRequest(request)) {sendJson(response,403,{error:'cross-site request rejected'});return}
    const configurationHarness = sessionHost.active
    const pluginHost = configurationHarness.ctx.pluginHost
    if (pluginHost === undefined) {sendJson(response,409,{error:'Plugin host is not assembled in this Profile'});return}
    const snapshot = async () => {
      const activeHost=sessionHost.active.ctx.pluginHost
      return {plugins:await Promise.all(activeHost.list().map(async info=>{
        try {return {name:info.name,description:info.description,status:info.status,configuration:await activeHost.configuration(info.name)??null}}
        catch(error){return {name:info.name,description:info.description,status:info.status,configuration:null,error:describeError(error)}}
      }))}
    }
    if(request.method==='GET'){sendJson(response,200,await snapshot());return}
    if(request.method!=='POST'&&request.method!=='PUT'){sendJson(response,405,{error:'method not allowed'});return}
    const gate=homeLease.state()
    if(gate.frozen||gate.freezing||closing||profileEditing||reloading||mutationsInFlight>0||sessionHost.profileReloadBlocker()!==undefined){sendJson(response,409,{error:'Finish running work and wait for this host to be ready'});return}
    if((await readProfileSource(profileFile)).revision!==activeProfileRevision){sendJson(response,409,{error:'Apply or reload the pending Profile before changing plugins'});return}
    // Recheck after the asynchronous disk read, before taking the gate.
    if(profileEditing||reloading||mutationsInFlight>0||sessionHost.active!==configurationHarness||sessionHost.profileReloadBlocker()!==undefined){sendJson(response,409,{error:'Host state changed; retry'});return}
    profileEditing=true
    try {
      const chunks:Buffer[]=[];let size=0
      for await(const chunk of request){const bytes=Buffer.from(chunk);size+=bytes.byteLength;if(size>64*1024){sendJson(response,413,{error:'Plugin configuration body too large'});return}chunks.push(bytes)}
      let body:Record<string,unknown>
      try{const parsed=JSON.parse(Buffer.concat(chunks).toString('utf8'));if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))throw new Error('body must be an object');body=parsed}catch(error){sendJson(response,400,{error:describeError(error)});return}
      const name=body.name
      if(typeof name!=='string'){sendJson(response,400,{error:'Plugin name required'});return}
      let plan:Awaited<ReturnType<typeof pluginHost.planConfiguration>>
      try{plan=await pluginHost.planConfiguration(name,body)}catch(error){sendJson(response,400,{error:describeError(error)});return}
      if(request.method==='POST'){sendJson(response,200,{name,revision:plan.revision,before:plan.before,after:plan.after});return}
      if(body.confirm!==true){sendJson(response,400,{error:'Confirm the configuration preview before applying'});return}
      const previousStatus=pluginHost.list().find(info=>info.name===name)?.status
      const previouslyLoaded=pluginHost.list().filter(info=>info.status==='loaded').map(info=>info.name)
      if(sessionHost.profileReloadBlocker()!==undefined||homeLease.state().frozen||homeLease.state().freezing||(await readProfileSource(profileFile)).revision!==activeProfileRevision||(await pluginHost.configuration(name))?.revision!==plan.revision){sendJson(response,409,{error:'Plugin or host state changed; refresh and retry'});return}
      stopProfileWatch?.();stopProfileWatch=undefined
      try{
        await writeFileAtomic(plan.file,plan.text,{permissions:0o600})
        const writtenRevision=plan.nextRevision
        const ok=await reloadOnce(candidate=>{
          const infos=candidate.ctx.pluginHost?.list()??[]
          const target=infos.find(info=>info.name===name)
          if(target?.status!==(previousStatus==='disabled'?'disabled':'loaded'))throw new Error(`Plugin "${name}" did not load: ${target?.error??target?.status??'missing'}`)
          const broken=previouslyLoaded.find(plugin=>infos.find(info=>info.name===plugin)?.status!=='loaded')
          if(broken!==undefined)throw new Error(`Previously loaded plugin "${broken}" did not reload`)
        },activeProfileRevision)
        if(!ok){
          const same=(await pluginHost.configuration(name))?.revision===writtenRevision
          if(same){if(plan.previous!==undefined)await writeFileAtomic(plan.file,plan.previous,{permissions:0o600});else await unlink(plan.file)}
          sendJson(response,409,{error:(profileStatus.warnings.at(-1)??'Plugin configuration reload failed')+(same?'; previous configuration restored':' ; external configuration changed, not overwritten')});return
        }
        sendJson(response,200,await snapshot())
      }finally{if(!closing)stopProfileWatch=await startProfileWatch()}
    }finally{profileEditing=false}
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
      const editorPath = url.split('?')[0] === '/api/profile/editor'
      if (editorPath) { await handleProfileEditor(request,response); return }
      if(url.split('?')[0]==='/api/plugins/configuration'){await handlePluginConfiguration(request,response);return}
      if ((profileEditing || reloading) && url.startsWith('/api/') && isStateChangingMethod(request.method)) { sendJson(response,409,{error:'Profile is being rebuilt; retry when it is ready'}); return }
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
      // 宿主自我描述：壳在连接/SSE 断开后可以重新发现地址、pid 与 record 位置。
      let infoPath: string | undefined
      try {
        infoPath = new URL(url, 'http://localhost').pathname
      } catch {
        infoPath = undefined
      }
      if (infoPath === '/api/hostd') {
        if (request.method !== 'GET') {
          sendJson(response, 405, { error: { code: 'method-not-allowed', message: 'hostd info is GET' } })
          return
        }
        sendJson(response, 200, {
          pid: process.pid,
          url: publicUrl,
          home: dataHome,
          startedAt,
          recordSeq: capabilityDaemon.log.events().length,
        })
        return
      }
      // home 写租约：register/release/freeze/unfreeze/status。freeze 是 A 升级的
      // 独占门；冻结或等待期间，任何 home 写都被 409 拒绝（/api/home/* 自身除外）。
      if (infoPath !== undefined && infoPath.startsWith('/api/home')) {
        if (infoPath === '/api/home/status') {
          if (request.method !== 'GET') {
            sendJson(response, 405, { error: { code: 'method-not-allowed', message: 'home status is GET' } })
            return
          }
          sendJson(response, 200, await homeLease.status())
          return
        }
        if (infoPath === '/api/home/writers') {
          if (request.method !== 'GET') {
            sendJson(response, 405, { error: { code: 'method-not-allowed', message: 'home writers is GET' } })
            return
          }
          const current = await homeLease.status()
          sendJson(response, 200, {
            writers: current.writers,
            reclaimed: current.reclaimed,
            frozen: current.frozen,
            freezing: current.freezing,
          })
          return
        }
        if (infoPath === '/api/home/writers/register') {
          const body = await readJsonBody(request)
          const lease = await homeLease.register({
            id: requiredString(body, 'id'),
            pid: requiredNumber(body, 'pid'),
            holder: requiredString(body, 'holder'),
            ...(typeof body.ttlMs === 'number' ? { ttlMs: body.ttlMs } : {}),
            ...(typeof body.recordId === 'string' && body.recordId !== '' ? { recordId: body.recordId } : {}),
          })
          const state = homeLease.state()
          sendJson(response, 200, { writer: lease, frozen: state.frozen, freezing: state.freezing })
          return
        }
        if (infoPath === '/api/home/writers/release') {
          const body = await readJsonBody(request)
          sendJson(response, 200, await homeLease.release(requiredString(body, 'id')))
          return
        }
        if (infoPath === '/api/home/freeze') {
          const body = await readJsonBody(request)
          const timeoutMs = typeof body.timeoutMs === 'number' ? body.timeoutMs : undefined
          const frozen = await homeLease.freeze(timeoutMs === undefined ? {} : { timeoutMs })
          sendJson(response, 200, { ...frozen, freezeEpoch: homeLease.state().freezeEpoch })
          return
        }
        if (infoPath === '/api/home/unfreeze') {
          await homeLease.unfreeze()
          sendJson(response, 200, { frozen: false, freezeEpoch: homeLease.state().freezeEpoch })
          return
        }
        sendJson(response, 404, { error: { code: 'unknown-route', message: `no home route for ${infoPath}` } })
        return
      }
      // 冻结门：/api/home/* 之外的任何写（会话、能力、配置）在 freezing/frozen 期间
      // 一律 409；不排队、不静默等待。
      if (isStateChangingMethod(request.method) && infoPath !== undefined && infoPath.startsWith('/api/')) {
        const gate = homeLease.state()
        if (gate.frozen) {
          sendJson(response, 409, {
            error: { code: 'home-frozen', message: 'home is frozen for an upgrade; writes are paused until it is unfrozen' },
          })
          return
        }
        if (gate.freezing) {
          sendJson(response, 409, {
            error: { code: 'home-freezing', message: 'home is draining writers for an upgrade; retry after it settles' },
          })
          return
        }
      }
      // 能力激活走自己的传输层：语义在 capability-runtime，这里只翻译 HTTP。
      let capabilityPath: string | undefined
      try {
        capabilityPath = new URL(url, 'http://localhost').pathname
      } catch {
        capabilityPath = undefined
      }
      if (capabilityPath !== undefined && capabilityPath.startsWith(CAPABILITY_PREFIX)) {
        await handleCapability(request, response, capabilityPath)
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
      response.writeHead(404, { 'content-type': 'application/json; charset=utf-8' })
      response.end(JSON.stringify({ error: 'not found' }))
    } catch (error) {
      if (error instanceof LeaseError) {
        sendJson(response, leaseStatusOf(error.code), { error: { code: error.code, message: error.message } })
        return
      }
      if (!response.headersSent) {
        response.writeHead(500, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
      } else {
        response.end()
      }
    }
  }

  const server = createServer((request, response) => {
    const path=(request.url??'/').split('?')[0]!
    const mutation=path.startsWith('/api/')&&path!=='/api/profile/editor'&&path!=='/api/plugins/configuration'&&isStateChangingMethod(request.method)
    if(mutation) mutationsInFlight+=1
    void handler(request,response).finally(()=>{if(mutation) mutationsInFlight-=1})
  })
  const port = options.port ?? 4173
  const host = bindHost
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => resolve())
  })
  const address = server.address()
  const actualPort = typeof address === 'object' && address !== null ? address.port : port
  const url = `http://${host}:${actualPort}`
  publicUrl = url
  // 发现文件让同 home 的其他壳（TUI）连上同一个 daemon，而不是各自再起一个。
  await publishCapabilityDaemon(dataHome, { url, pid: process.pid })
  return {
    url,
    sessionId: initial.sessionId,
    close: async (): Promise<void> => {
      closing = true
      const failures = await releaseHostResources([
        // 先停 profile 监听与 SSE 连接，否则 server.close() 会一直等长连接。
        () => stopProfileWatch?.(),
        () => uiPluginEvents.close(),
        () => new Promise<void>((resolve, reject) => {
          server.close((error) => error ? reject(error) : resolve())
          server.closeAllConnections()
        }),
        // preview 租约按 host-shutdown 结算，最后才交还 home 的写权。
        () => capabilityDaemon.close(),
        () => unpublishCapabilityDaemon(dataHome),
        () => sessionHost.dispose(),
        () => homeLease.close(),
      ])
      if (failures.length === 1) throw failures[0]
      if (failures.length > 1) {
        throw new AggregateError(failures, 'hostd shutdown failed', { cause: failures[0] })
      }
    },
  }
  } catch (error) {
    const failures = await releaseHostResources(startupWriters)
    if (failures.length > 0) {
      throw new AggregateError([error, ...failures], 'hostd startup and writer cleanup failed', { cause: error })
    }
    throw error
  }
}


