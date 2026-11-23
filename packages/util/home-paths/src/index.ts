/**
 * harness 的目录约定：home、sessions 与单个会话文件。
 *
 * 默认 home 是当前工作目录下的 `.harness`；`HARNESS_HOME` 可以覆盖它。
 * 这里只算路径，不读写；创建目录由调用方决定。
 *
 * @module @new-harness/home-paths
 */

import { join, resolve } from 'node:path'

/** 一个 harness home 的路径集合。 */
export interface HarnessPaths {
  /** home 根目录。 */
  readonly home: string
  /** 会话日志目录。 */
  readonly sessions: string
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
