/**
 * keep 前的门槛：回答「这份候选有没有把自己改坏」。
 *
 * 一条门槛是一组检查，不是一个探针。每一项各自成立才算过；任何一项失败，keep
 * 拒绝并指出是哪一项。检查清单属于策略，可以整体替换（`KeepGate`），keep 事务
 * 不知道里面查了什么。
 *
 * 默认清单（对着候选 artifact 与候选 hostd 跑，不碰 live）：
 *
 * - `artifact`：重新算内容身份，必须还是候选登记的那个；schema 必须与 current 一致。
 * - `boot`（world）：候选 hostd 的 `/api/status` 必须答 200，并且报告它写的是候选的
 *   scratch home——这一条同时证明「候选在跑」和「候选没写 live」。
 * - `records`（world）：`/api/sessions` 必须能读出会话列表：record 存储在这份 artifact
 *   里是可读的。
 * - `proxy`（壳）：preview-shell 必须能把 API 请求送到 current hostd。壳候选没有自己的
 *   hostd，它的运行期证据就是这条通路；preview 对写一律 403，所以只探一个 GET。
 * - `shell`：artifact 的壳内容与 current 不同时，候选壳的 `/shell-health` 必须健康。
 * - `types`（world）：world artifact 的源码要能过 `tsc --noEmit`。world 构建本身只装载
 *   入口（tsx 不做类型检查），类型错误在这一步才挡得住。
 *
 * 这些检查都跑在产物上；整仓 `npm run check` 与测试套件跑不到候选源码上
 * （worktree 的 workspace 解析命中 live 包），它们不在这张清单里。
 *
 * @module @new-harness/supervisor/gate
 */

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { stat, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { readReleaseIdentity } from '../../../packages/release/src/index.ts'
import type { CandidateRef, WorldRef } from './state.ts'

const run = promisify(execFile)

/** 一项检查的结果。 */
export interface GateCheck {
  /** 检查名。 */
  readonly name: 'artifact' | 'boot' | 'records' | 'proxy' | 'shell' | 'types'
  /** 通过为 true。 */
  readonly ok: boolean
  /** 人读说明；失败时必须说清原因。 */
  readonly detail: string
}

/** 门槛的明确失败：哪一项没过、其它项的结果一起交回。 */
export class KeepGateError extends Error {
  /** 错误分类。 */
  readonly code = 'gate-failed' as const
  /** 没过的检查名。 */
  readonly check: GateCheck['name']
  /** 全部检查结果，按执行顺序。 */
  readonly checks: readonly GateCheck[]

  /**
   * @param check - 没过的检查。
   * @param checks - 全部结果。
   */
  constructor(check: GateCheck['name'], checks: readonly GateCheck[]) {
    const failed = checks.find((entry) => entry.name === check)
    super(`keep refused by the "${check}" gate: ${failed?.detail ?? 'no detail'}; the candidate is still staged and current was not changed`)
    this.name = 'KeepGateError'
    this.check = check
    this.checks = Object.freeze([...checks])
  }
}

/** 一次门槛检查的输入。 */
export interface GateRequest {
  /** supervisor home（候选 root 与 release root 都在它下面）。 */
  readonly home: string
  /** live 仓库；types 检查用它取 tsconfig。 */
  readonly repo: string
  /** 稳定 node_modules；types 检查用它找 tsc 与 @types。 */
  readonly nodeModulesSource: string
  /** 跑 tsc 的 node 解释器。 */
  readonly nodeExecutable: string
  /** 候选。 */
  readonly candidate: CandidateRef
  /** 当前 world。 */
  readonly current: WorldRef
  /** 候选 hostd 的 scratch home。 */
  readonly candidateHome: string
  /** 类型检查超时（毫秒）。 */
  readonly typesTimeoutMs: number
}

/** 门槛策略：给一份候选，返回每一项检查的结果；不过就抛 {@link KeepGateError}。 */
export type KeepGate = (request: GateRequest) => Promise<readonly GateCheck[]>

/**
 * 把一项检查的结果收集起来并保持顺序。
 * @param checks - 已收集的结果。
 * @param name - 检查名。
 * @param run - 检查本体；抛错即失败，错误文本作为说明。
 * @returns 追加后的结果。
 */
async function collect(
  checks: GateCheck[],
  name: GateCheck['name'],
  action: () => Promise<string>,
): Promise<GateCheck[]> {
  try {
    const detail = await action()
    checks.push({ name, ok: true, detail })
  } catch (error) {
    checks.push({ name, ok: false, detail: error instanceof Error ? error.message : String(error) })
  }
  return checks
}

/**
 * 读一个 URL 的 JSON 体；非 2xx 视为失败。
 * @param url - 地址。
 * @param timeoutMs - 超时。
 * @returns 解析后的体与状态。
 */
async function readJson(url: string, timeoutMs: number): Promise<{ status: number; body: unknown }> {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
  const text = await response.text()
  let body: unknown
  try {
    body = text === '' ? undefined : JSON.parse(text)
  } catch {
    body = text
  }
  if (!response.ok) {
    throw new Error(`${url} answered HTTP ${response.status}: ${typeof body === 'string' ? body.slice(0, 200) : JSON.stringify(body).slice(0, 200)}`)
  }
  return { status: response.status, body }
}

/**
 * 默认门槛。
 * @param request - 候选、current 与运行环境。
 * @returns 每一项检查的结果。
 */
export const defaultKeepGate: KeepGate = async (request: GateRequest): Promise<readonly GateCheck[]> => {
  const artifactDir = request.candidate.release.directory
  const checks: GateCheck[] = []
  const liveIdentity = await readReleaseIdentity(request.current.directory)
  let artifactShell = liveIdentity.content.shell

  await collect(checks, 'artifact', async () => {
    const identity = await readReleaseIdentity(artifactDir)
    if (identity.releaseId !== request.candidate.release.releaseId) {
      throw new Error(`artifact ${artifactDir} no longer hashes to ${request.candidate.release.releaseId.slice(0, 8)}; it changed after staging`)
    }
    if (identity.content.schema !== request.current.schema) {
      throw new Error('artifact schema differs from the live schema; schema migration is not part of a keep')
    }
    artifactShell = identity.content.shell
    return `release ${identity.releaseId.slice(0, 8)}, schema matches current`
  })

  if (request.candidate.kind === 'world') {
    await collect(checks, 'boot', async () => {
      const { body } = await readJson(`${request.candidate.url}/api/status`, 2_000)
      if (typeof body !== 'object' || body === null) {
        throw new Error(`${request.candidate.url}/api/status did not return an object`)
      }
      const status = body as Record<string, unknown>
      if (status.home !== request.candidateHome) {
        throw new Error(`candidate hostd reports home ${String(status.home)} but its scratch home is ${request.candidateHome}`)
      }
      return 'candidate hostd is up on its own home'
    })

    await collect(checks, 'records', async () => {
      const { body } = await readJson(`${request.candidate.url}/api/sessions`, 2_000)
      if (typeof body !== 'object' || body === null || !Array.isArray((body as Record<string, unknown>).sessions)) {
        throw new Error(`${request.candidate.url}/api/sessions did not return a session list`)
      }
      const sessions = (body as Record<string, unknown>).sessions as unknown[]
      return `record store answers with ${sessions.length} session(s)`
    })
  } else {
    // 壳候选没有自己的 hostd：它的运行期证据是「preview 代理能把 API 送到 current hostd」。
    // preview-shell 对写是 403，所以这里只要一个 GET。
    await collect(checks, 'proxy', async () => {
      await readJson(`${request.candidate.previewUrl}/api/status`, 2_000)
      return `candidate shell reaches hostd through ${request.candidate.previewUrl}`
    })
  }

  await collect(checks, 'shell', async () => {
    if (artifactShell === liveIdentity.content.shell) return 'shell content is unchanged from current'
    await readJson(`${request.candidate.previewUrl}/shell-health`, 2_000)
    return `candidate shell answers on ${request.candidate.previewUrl}`
  })

  if (request.candidate.kind === 'world') {
    await collect(checks, 'types', async () => {
      // 配置放在临时目录：artifact 是内容寻址的产物，type check 不在里面留文件。
      // 因此 include/typeRoots 都写绝对路径，glob 用 `/` 分隔。
      const configFile = join(tmpdir(), `keep-types-${randomUUID()}.json`)
      const absolute = (path: string): string => resolve(path).replaceAll('\\', '/')
      const config = {
        extends: absolute(join(request.repo, 'tsconfig.json')),
        compilerOptions: { typeRoots: [absolute(join(artifactDir, 'node_modules', '@types'))] },
        // 只查 artifact 里的源码：tests 会 import 只在 live 仓库里存在的包，把它们
        // 拖进 program 就等于拿 live 源码冒充候选，类型错误会算到错的头上。
        include: [absolute(join(artifactDir, 'hostd', 'packages', '**', 'src')), absolute(join(artifactDir, 'hostd', 'src', 'apps', 'hostd'))],
        exclude: [absolute(join(artifactDir, 'hostd', 'packages', 'client-ui')), absolute(join(artifactDir, 'node_modules'))],
      }
      await writeFile(configFile, `${JSON.stringify(config, null, 2)}\n`, 'utf8')
      try {
        const tsc = join(request.nodeModulesSource, 'typescript', 'bin', 'tsc')
        await stat(tsc)
        const result = await run(request.nodeExecutable, [tsc, '--noEmit', '-p', configFile], {
          maxBuffer: 16 * 1024 * 1024,
          windowsHide: true,
          timeout: request.typesTimeoutMs,
        })
        const lines = `${result.stdout ?? ''}`.split(/\r?\n/).filter((line) => line.trim() !== '')
        return `tsc --noEmit passed on the artifact source (${lines.length} line(s) of output)`
      } catch (error) {
        const failure = error as { stdout?: string; stderr?: string; message?: string }
        const output = [failure.stdout ?? '', failure.stderr ?? '', failure.message ?? '']
          .join('\n').split(/\r?\n/).filter((line) => line.trim() !== '').slice(0, 12)
        throw new Error(`tsc --noEmit failed on the artifact source: ${output.join(' | ')}`)
      } finally {
        await unlink(configFile).catch(() => undefined)
      }
    })
  }

  const failed = checks.filter((entry) => !entry.ok)
  if (failed.length > 0) throw new KeepGateError(failed[0]!.name, checks)
  return checks
}
