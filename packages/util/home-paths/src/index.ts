/**
 * harness 的目录约定与 home 身份：home、sessions、单个会话文件与 `home.json`。
 *
 * 默认 home 是当前工作目录下的 `.harness`；`HARNESS_HOME` 可以覆盖它。
 * `home.json` 是 home 的身份文件，由创建者（`createHarness()`）写一次；
 * 其他进程只读它，用同一个 `homeId` 认出同一个 home。备份、迁移与 supervisor
 * 靠它把 home 接回原来的身份，而不是各自维护一份 id。
 *
 * 路径函数只算路径；身份函数是唯一会创建 home 目录与写文件的地方。
 *
 * @module @new-harness/home-paths
 */

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

/** home 身份文件名，位于 home 根目录。 */
export const HOME_IDENTITY_FILE = 'home.json'

/** 一个 harness home 的路径集合。 */
export interface HarnessPaths {
  /** home 根目录。 */
  readonly home: string
  /** 会话日志目录。 */
  readonly sessions: string
}

/** `home.json` 的身份形状；`format` 是格式标记，只认 `harness.home/1`。 */
export interface HomeIdentity {
  /** 格式标记。 */
  readonly format: 'harness.home/1'
  /** 这个 home 的身份，创建时生成，之后不变。 */
  readonly homeId: string
  /** 创建时间（毫秒时间戳）。 */
  readonly createdAt: number
}

/**
 * 解析 harness home。
 * @param env - 环境变量，读取 `HARNESS_HOME`。
 * @param cwd - 相对路径的基准目录。
 * @returns 绝对路径。
 */
export function resolveHarnessHome(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): string {
  const configured = env.HARNESS_HOME?.trim()
  return configured === undefined || configured.length === 0
    ? join(cwd, '.harness')
    : resolve(cwd, configured)
}

/**
 * 一个 home 下的标准路径。
 * @param home - home 根目录。
 * @returns home 与 sessions 两个绝对路径。
 */
export function harnessPaths(home: string): HarnessPaths {
  return Object.freeze({ home, sessions: join(home, 'sessions') })
}

/**
 * 某个会话的 JSONL 文件路径。
 * @param home - home 根目录。
 * @param sessionId - 会话 id。
 * @returns 文件绝对路径。
 */
export function sessionFile(home: string, sessionId: string): string {
  return join(home, 'sessions', `${sessionId}.jsonl`)
}

/** `home.json` 的完整路径。 */
function homeIdentityFile(home: string): string {
  return join(home, HOME_IDENTITY_FILE)
}

/**
 * 解析并校验 `home.json` 的内容。
 *
 * 坏 JSON、未知 `format`、缺 `homeId` 或 `createdAt` 都抛错，错误里带文件
 * 路径；不补默认值，不把坏文件当成空 home。
 * @param file - `home.json` 的完整路径，用于错误信息。
 * @param raw - 文件原文。
 * @returns 校验后的冻结身份对象。
 */
function parseHomeIdentity(file: string, raw: string): HomeIdentity {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new Error(`home identity file ${file} is not valid JSON: ${reason}`)
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`home identity file ${file} must contain a JSON object`)
  }
  const record = parsed as Record<string, unknown>
  if (record.format !== 'harness.home/1') {
    throw new Error(
      `home identity file ${file} has unknown format ${JSON.stringify(record.format)}; expected "harness.home/1"`,
    )
  }
  if (typeof record.homeId !== 'string' || record.homeId.length === 0) {
    throw new Error(`home identity file ${file} is missing a non-empty homeId`)
  }
  if (typeof record.createdAt !== 'number' || !Number.isFinite(record.createdAt)) {
    throw new Error(`home identity file ${file} is missing a finite createdAt`)
  }
  return Object.freeze({
    format: 'harness.home/1',
    homeId: record.homeId,
    createdAt: record.createdAt,
  })
}

/**
 * 读一个 home 的身份。
 *
 * 文件不存在返回 `undefined`；存在但内容坏时抛错（错误里带文件路径）。
 * 只读，不创建目录，也不改写文件。
 * @param home - home 根目录。
 * @returns 身份对象；文件不存在时为 undefined。
 */
export async function readHomeIdentity(home: string): Promise<HomeIdentity | undefined> {
  const file = homeIdentityFile(home)
  let raw: string
  try {
    raw = await readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  return parseHomeIdentity(file, raw)
}

/**
 * 确保 home 有身份文件，返回它的身份。
 *
 * `mkdir -p` 后以 `wx` 独占创建：文件已存在时读回并校验后返回，不覆盖、
 * 不重写 `createdAt`。两个并发调用只有一个写成功，另一个走 EEXIST 读回，
 * 因此拿到同一个 `homeId`。坏文件直接抛错，不补默认值。
 * @param home - home 根目录。
 * @returns 这个 home 的身份对象。
 */
export async function ensureHomeIdentity(home: string): Promise<HomeIdentity> {
  await mkdir(home, { recursive: true })
  const file = homeIdentityFile(home)
  const identity: HomeIdentity = Object.freeze({
    format: 'harness.home/1',
    homeId: randomUUID(),
    createdAt: Date.now(),
  })
  try {
    await writeFile(file, `${JSON.stringify(identity)}\n`, { flag: 'wx', mode: 0o644 })
    return identity
  } catch (error) {
    // 只有“已被别人创建”是预期分支：读回并校验；其余 I/O 错误原样抛出。
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  const existing = await readHomeIdentity(home)
  // EEXIST 与读回之间文件被删掉：这是真实失败，不静默重建一份新身份。
  if (existing === undefined) {
    throw new Error(`home identity file ${file} disappeared after the exclusive create reported it exists`)
  }
  return existing
}
