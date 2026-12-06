/**
 * registry 安装：把 npm spec 变成可安装的本地源目录。
 *
 * 职责只有三件事：
 * 1. 解析 spec（`name` / `name@version` / `name@range` / `@scope/name@...`）；
 * 2. 用宿主自带的 npm CLI 执行 `npm pack <spec> --ignore-scripts --json
 *    --pack-destination <temp>` 拉 tarball——registry、tag、range、auth、proxy
 *    全部交给 npm，平台不自己实现 registry 协议；
 * 3. 自己解 gzip/tar 并校验条目：拒绝绝对路径、`..`、符号链接/硬链接与其它
 *    特殊条目。解出来的源目录再交给 `transaction.ts` 的安装事务。
 *
 * `--ignore-scripts` 保证 npm 不会执行包里的生命周期脚本；平台也从不跑
 * `npm install`，所以插件依赖由平台自己的递归安装处理（见 `PluginHost`）。
 *
 * @module @new-harness/plugin/registry
 */

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import { gunzip } from 'node:zlib'
import { isPluginName } from './manifest.ts'

/** promisify 后的 gunzip。 */
const gunzipAsync = promisify(gunzip)

/** npm pack 的默认超时。 */
const DEFAULT_TIMEOUT_MS = 120_000

/** tar 头长度。 */
const TAR_BLOCK = 512

/** 解析后的 registry spec。 */
export interface RegistrySpec {
  /** npm 包名（也是插件名）。 */
  readonly name: string
  /** `@` 后的 tag/version/range；没有时省略。 */
  readonly selector?: string
  /** 原始 spec 文本。 */
  readonly raw: string
}

/** `fetchRegistryTarball()` 的选项。 */
export interface RegistryFetchOptions {
  /** npm registry 地址；省略时用 npm 自己的配置。 */
  readonly registry?: string
  /** `npm pack` 超时毫秒数；缺省 120000。 */
  readonly timeoutMs?: number
}

/** 拉到本地的一个 registry tarball。 */
export interface RegistryTarball {
  /** tarball 绝对路径。 */
  readonly tarballPath: string
  /** npm pack 输出的文件名。 */
  readonly filename: string
  /** npm 报告的 SRI；npm 没给时省略。 */
  readonly integrity?: string
}

/**
 * 解析 registry spec。
 *
 * 支持普通名与 scoped 名，以及可选的 `@tag` / `@version` / `@range`；selector
 * 的合法性交给 npm（它认识 tag 与完整 range 语法），这里只拒绝空 selector。
 * @param spec - 用户输入的 spec。
 * @returns 解析后的包名与 selector。
 */
export function parseRegistrySpec(spec: string): RegistrySpec {
  if (typeof spec !== 'string' || spec.trim() === '') {
    throw new Error('registry spec must be a non-empty string')
  }
  const text = spec.trim()
  const slash = text.indexOf('/')
  const at = text.lastIndexOf('@')
  const hasSelector = at > 0 && (slash === -1 || at > slash)
  const name = hasSelector ? text.slice(0, at) : text
  if (!isPluginName(name)) {
    throw new Error(`invalid registry spec "${spec}": "${name}" is not a valid plugin name`)
  }
  if (hasSelector && text.slice(at + 1).trim() === '') {
    throw new Error(`invalid registry spec "${spec}": version or range after "@" is empty`)
  }
  const selector = hasSelector ? text.slice(at + 1).trim() : undefined
  return Object.freeze({
    name,
    ...(selector === undefined ? {} : { selector }),
    raw: text,
  })
}

/**
 * 找到宿主正在使用的 npm CLI 入口。
 *
 * 优先 `npm_execpath`（npm/npx 启动子进程时设置），否则用与 node 同级的 npm
 * 安装；两者都没有时明确失败，不静默换用 PATH 里的其它 npm。
 * @returns `npm-cli.js` 的绝对路径。
 */
function npmCliPath(): string {
  const execpath = process.env.npm_execpath
  if (execpath !== undefined && execpath.endsWith('npm-cli.js') && existsSync(execpath)) return execpath
  const candidate = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
  if (existsSync(candidate)) return candidate
  throw new Error(
    'cannot locate the npm CLI (npm_execpath is unset and node_modules/npm is not next to node); '
    + 'registry install needs the npm command',
  )
}

/**
 * 取错误输出的尾部，避免把整段 npm 日志塞进错误。
 * @param text - 原始输出。
 * @returns 末尾最多 600 个字符。
 */
function tail(text: string): string {
  const trimmed = text.trim()
  return trimmed.length <= 600 ? trimmed : `...${trimmed.slice(-600)}`
}

/**
 * 执行 `npm pack`。
 * @param args - npm CLI 之后的参数。
 * @param cwd - 子进程工作目录。
 * @param timeoutMs - 超时毫秒数。
 * @param spec - 原始 spec，用于错误信息。
 * @returns npm 的 stdout 与 stderr。
 */
async function runNpmPack(
  args: readonly string[],
  cwd: string,
  timeoutMs: number,
  spec: string,
): Promise<{ stdout: string; stderr: string }> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`npm pack timeout must be a positive number, got ${timeoutMs}`)
  }
  return await new Promise((resolvePromise, reject) => {
    execFile(
      process.execPath,
      [...args],
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
        env: {
          ...process.env,
          npm_config_update_notifier: 'false',
          npm_config_fund: 'false',
          npm_config_audit: 'false',
          npm_config_loglevel: 'error',
        },
      },
      (error, stdout, stderr) => {
        if (error !== null) {
          reject(new Error(`npm pack "${spec}" failed: ${tail(stderr) || tail(stdout) || error.message}`))
          return
        }
        resolvePromise({ stdout, stderr })
      },
    )
  })
}

/**
 * 构造一次 `npm pack` 的参数（不含 npm CLI 自身路径）。
 *
 * 独立导出是为了让契约测试能确认 `--ignore-scripts`、隔离 cache 与 registry
 * 透传都在参数里，而不是靠观察副作用猜。
 * @param spec - registry spec。
 * @param workDir - 本包的临时工作目录。
 * @param registry - 可选 registry 地址。
 * @returns npm CLI 之后的参数。
 */
export function registryPackArgs(spec: string, workDir: string, registry?: string): string[] {
  return [
    'pack',
    spec,
    '--ignore-scripts',
    '--json',
    '--pack-destination',
    join(workDir, 'pack'),
    '--cache',
    join(workDir, 'npm-cache'),
    '--no-audit',
    '--no-fund',
    '--loglevel',
    'error',
    ...(registry === undefined ? [] : ['--registry', registry]),
  ]
}

/**
 * 通过 npm 拉取一个 registry 包的 tarball。
 *
 * 临时隔离 npm cache，避免用户缓存把已被 registry 换掉的版本带回来；registry
 * 地址透传给 npm，auth/proxy 走 npm 自己的配置。
 * @param spec - registry spec。
 * @param workDir - 本包的临时工作目录。
 * @param options - registry 与超时。
 * @returns 本地 tarball。
 */
export async function fetchRegistryTarball(
  spec: string,
  workDir: string,
  options: RegistryFetchOptions = {},
): Promise<RegistryTarball> {
  const packDir = join(workDir, 'pack')
  await mkdir(packDir, { recursive: true })
  const args = [npmCliPath(), ...registryPackArgs(spec, workDir, options.registry)]
  const { stdout, stderr } = await runNpmPack(args, workDir, options.timeoutMs ?? DEFAULT_TIMEOUT_MS, spec)
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout.trim())
  } catch {
    throw new Error(`npm pack "${spec}" returned unparseable JSON: ${tail(stdout) || tail(stderr)}`)
  }
  if (!Array.isArray(parsed) || parsed.length !== 1) {
    throw new Error(`npm pack "${spec}" returned unexpected JSON output: ${tail(stdout)}`)
  }
  const entry = parsed[0] as { filename?: unknown; integrity?: unknown }
  if (typeof entry.filename !== 'string' || entry.filename.trim() === '') {
    throw new Error(`npm pack "${spec}" did not report a tarball filename`)
  }
  const tarballPath = join(packDir, entry.filename)
  if (!existsSync(tarballPath)) {
    throw new Error(`npm pack "${spec}" did not produce "${tarballPath}"`)
  }
  return Object.freeze({
    tarballPath,
    filename: entry.filename,
    ...(typeof entry.integrity === 'string' && entry.integrity.trim() !== '' ? { integrity: entry.integrity } : {}),
  })
}

/**
 * 读一个 tar 头里的以 NUL 结尾的字符串字段。
 * @param header - 512 字节头。
 * @param offset - 字段起点。
 * @param length - 字段长度。
 * @returns 去掉 NUL 与尾部空白的文本。
 */
function headerField(header: Buffer, offset: number, length: number): string {
  const slice = header.subarray(offset, offset + length)
  const end = slice.indexOf(0)
  return (end === -1 ? slice : slice.subarray(0, end)).toString('utf8').replace(/\s+$/, '')
}

/**
 * 读 tar 头里的八进制数字字段。
 * @param header - 512 字节头。
 * @param offset - 字段起点。
 * @param length - 字段长度。
 * @returns 数字；空字段按 0，坏字段按 NaN。
 */
function headerOctal(header: Buffer, offset: number, length: number): number {
  const text = headerField(header, offset, length).trim()
  if (text === '') return 0
  const value = Number.parseInt(text, 8)
  return Number.isSafeInteger(value) ? value : Number.NaN
}

/**
 * 校验 tar 头校验和；损坏的归档在这里明确失败。
 * @param header - 512 字节头。
 * @returns 合法时为 true。
 */
function headerValid(header: Buffer): boolean {
  const stored = headerOctal(header, 148, 8)
  if (!Number.isFinite(stored)) return false
  let sum = 0
  for (let index = 0; index < TAR_BLOCK; index += 1) {
    sum += index >= 148 && index < 156 ? 0x20 : header[index] ?? 0
  }
  return sum === stored
}

/**
 * 校验解包条目的相对路径。
 * @param path - tar 条目名。
 * @returns 原路径；不安全时抛错。
 */
function validateEntryPath(path: string): string {
  if (path === '' || path.includes('\\') || path.includes('\0')) {
    throw new Error(`plugin tarball contains an invalid entry path: ${JSON.stringify(path)}`)
  }
  if (isAbsolute(path) || /^[A-Za-z]:/.test(path)) {
    throw new Error(`plugin tarball contains an absolute entry path: ${path}`)
  }
  for (const segment of path.split('/')) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new Error(`plugin tarball contains a path traversal entry: ${path}`)
    }
  }
  return path
}

/**
 * 解析 pax 扩展头，取 `path=` 覆盖值。
 * @param data - pax 记录字节。
 * @returns 覆盖路径；没有时为 undefined。
 */
function parsePaxPath(data: Buffer): string | undefined {
  let offset = 0
  let path: string | undefined
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset)
    if (space === -1) break
    const length = Number.parseInt(data.subarray(offset, space).toString('utf8'), 10)
    if (!Number.isSafeInteger(length) || length <= 0 || offset + length > data.length) break
    const record = data.subarray(space + 1, offset + length - 1).toString('utf8')
    const equals = record.indexOf('=')
    if (equals > 0 && record.slice(0, equals) === 'path') path = record.slice(equals + 1)
    offset += length
  }
  return path
}

/**
 * 解 gzip 后的 tar 字节并安全落盘。
 *
 * 只接受普通文件、目录与 pax 扩展头；符号链接、硬链接、设备文件、GNU 长名
 * 之外的稀有类型全部拒绝。写入前校验相对路径与最终路径都留在目标目录内。
 * @param tar - 已 gunzip 的 tar 字节。
 * @param destination - 解包目录。
 */
async function extractTar(tar: Buffer, destination: string): Promise<void> {
  let offset = 0
  let pendingPath: string | undefined
  while (offset + TAR_BLOCK <= tar.length) {
    const header = tar.subarray(offset, offset + TAR_BLOCK)
    if (header.every((byte) => byte === 0)) return
    if (!headerValid(header)) {
      throw new Error('plugin tarball is not a valid tar archive (header checksum mismatch)')
    }
    const name = headerField(header, 0, 100)
    const prefix = headerField(header, 345, 155)
    const mode = headerOctal(header, 100, 8)
    const size = headerOctal(header, 124, 12)
    if (!Number.isFinite(size) || size < 0) {
      throw new Error(`plugin tarball entry "${name}" has an invalid size`)
    }
    const typeflag = String.fromCharCode(header[156] ?? 0) || '0'
    offset += TAR_BLOCK
    const data = tar.subarray(offset, offset + size)
    const next = offset + Math.ceil(size / TAR_BLOCK) * TAR_BLOCK
    if (next > tar.length) throw new Error(`plugin tarball entry "${name}" is truncated`)
    if (typeflag === 'x') {
      pendingPath = parsePaxPath(data) ?? pendingPath
      offset = next
      continue
    }
    if (typeflag === 'g') {
      throw new Error('plugin tarball contains a global pax header, which is not supported')
    }
    if (typeflag === 'L') {
      pendingPath = data.toString('utf8').replace(/\0.*$/s, '')
      offset = next
      continue
    }
    const entryPath = validateEntryPath(pendingPath ?? (prefix === '' ? name : `${prefix}/${name}`))
    pendingPath = undefined
    const target = resolve(destination, entryPath)
    const rel = relative(destination, target)
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
      throw new Error(`plugin tarball entry escapes the extraction directory: ${entryPath}`)
    }
    if (typeflag === '5') {
      await mkdir(target, { recursive: true })
    } else if (typeflag === '0' || typeflag === '\0') {
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, data, { mode: Number.isFinite(mode) ? (mode & 0o777) : 0o644 })
    } else {
      throw new Error(`plugin tarball contains an unsupported entry type "${typeflag}": ${entryPath}`)
    }
    offset = next
  }
}

/**
 * 找到解包目录里真正含 `plugin.json` 的包根。
 *
 * npm tarball 通常把文件放在 `package/` 下；也接受根目录直接是包或唯一顶层
 * 目录是包的情形。找不到时明确报错。
 * @param destination - 解包目录。
 * @returns 包根绝对路径。
 */
async function resolvePackageRoot(destination: string): Promise<string> {
  const candidates = [destination, join(destination, 'package')]
  for (const candidate of candidates) {
    try {
      if ((await stat(join(candidate, 'plugin.json'))).isFile()) return candidate
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  const entries = await readdir(destination, { withFileTypes: true })
  const directories = entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
  if (directories.length === 1) {
    const only = join(destination, directories[0]!.name)
    try {
      if ((await stat(join(only, 'plugin.json'))).isFile()) return only
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  throw new Error('plugin tarball does not contain plugin.json')
}

/**
 * 把一个 registry tarball 解到本地目录并返回包根。
 * @param tarballPath - tarball 路径。
 * @param destination - 解包目录。
 * @returns 含 `plugin.json` 的包根。
 */
export async function extractPluginTarball(tarballPath: string, destination: string): Promise<string> {
  const archive = await readFile(tarballPath)
  let tar: Buffer
  try {
    tar = await gunzipAsync(archive)
  } catch (error) {
    throw new Error(
      `plugin tarball "${tarballPath}" is not a valid gzip archive: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  await mkdir(destination, { recursive: true })
  await extractTar(tar, destination)
  return await resolvePackageRoot(destination)
}
