/**
 * 后台任务：在工作目录里启动命令，保留有界输出，提供 start/list/output/kill。
 *
 * 任务只活在当前 harness；关闭时不会自动 kill，需由宿主或工具显式处理。
 * `job_start` 走审批钩子，默认拒绝；输出按字节上限截断。
 *
 * @module @new-harness/jobs
 */

import { spawn } from 'node:child_process'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import type { Context } from 'cordis'
import type { ApprovalService } from '@new-harness/approval'
import type { ToolDefinition, ToolResult } from '@new-harness/tools'

/** 审批请求。 */
export interface JobApprovalRequest {
  /** 要执行的命令。 */
  readonly command: string
  /** 工作目录。 */
  readonly cwd: string
}

/** 审批函数。 */
export type JobApprover = (request: JobApprovalRequest) => boolean | Promise<boolean>

/** 一个任务的状态。 */
export type JobStatus = 'running' | 'exited' | 'killed' | 'failed'

/** 任务的公开信息。 */
export interface JobInfo {
  /** 任务 id。 */
  readonly id: string
  /** 命令原文。 */
  readonly command: string
  /** 当前状态。 */
  readonly status: JobStatus
  /** 退出码；未结束时省略。 */
  readonly exitCode?: number
  /** 启动时间（epoch 毫秒）。 */
  readonly startedAt: number
  /** 结束时间（epoch 毫秒）；未结束时省略。 */
  readonly endedAt?: number
}

/** `mountJobTools()` 的选项。 */
export interface JobToolOptions {
  /** 工作目录。 */
  readonly cwd: string
  /** 启动任务的审批；缺省使用 ctx.approval，再缺省拒绝。 */
  readonly approve?: JobApprover
  /** 显式 approval；缺省使用 `ctx.approval`。 */
  readonly approval?: ApprovalService
  /** 单个任务输出上限；默认 256 KiB。 */
  readonly maxOutputBytes?: number
  /** 任务最长运行时间；默认 10 分钟。 */
  readonly timeoutMs?: number
}

/** 默认输出上限。 */
const DEFAULT_MAX_OUTPUT_BYTES = 256 * 1024

/** 默认超时。 */
const DEFAULT_TIMEOUT_MS = 10 * 60_000

/** 内部任务记录。 */
interface JobRecord {
  readonly info: JobInfo
  readonly child: ChildProcessWithoutNullStreams
  output: string
  truncated: boolean
  readonly wait: Promise<void>
}

/**
 * 挂载后台任务工具。
 * @param ctx - 拥有 tools 服务的 context。
 * @param options - 目录、审批与限制。
 * @returns 移除工具并 kill 所有任务的 disposer。
 */
export function mountJobTools(ctx: Context, options: JobToolOptions): () => void {
  const cwd = options.cwd
  const approval = options.approval ?? ctx.approval
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const jobs = new Map<string, JobRecord>()
  let counter = 0
  const disposers: Array<() => void> = []

  const start = async (command: string): Promise<JobInfo> => {
    if (typeof command !== 'string' || command.trim().length === 0) throw new Error('command must be non-empty')
    const allowed = options.approve !== undefined
      ? await options.approve({ command, cwd })
      : approval === undefined
        ? false
        : await approval.decide({ kind: 'command', command, cwd, tool: 'job_start' })
    if (!allowed) throw new Error('job start rejected by policy')
    counter += 1
    const id = `job-${counter}`
    const child = spawn(command, {
      cwd,
      shell: true,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let record!: JobRecord
    const startedAt = Date.now()
    const info: JobInfo = { id, command, status: 'running', startedAt }
    record = {
      info,
      child,
      output: '',
      truncated: false,
      wait: new Promise<void>((resolve) => {
        const append = (chunk: Buffer): void => {
          if (record.truncated) return
          const remaining = maxOutputBytes - Buffer.byteLength(record.output, 'utf8')
          if (chunk.length > remaining) {
            record.output += chunk.subarray(0, Math.max(0, remaining)).toString('utf8')
            record.truncated = true
            return
          }
          record.output += chunk.toString('utf8')
        }
        child.stdout.on('data', append)
        child.stderr.on('data', append)
        const timer = setTimeout(() => {
          child.kill()
        }, timeoutMs)
        child.on('close', (code, signal) => {
          clearTimeout(timer)
          ;(record.info as { status: JobStatus }).status = signal !== null ? 'killed' : code === 0 ? 'exited' : 'failed'
          ;(record.info as { exitCode?: number }).exitCode = code ?? undefined
          ;(record.info as { endedAt?: number }).endedAt = Date.now()
          resolve()
        })
        child.on('error', () => {
          clearTimeout(timer)
          ;(record.info as { status: JobStatus }).status = 'failed'
          ;(record.info as { endedAt?: number }).endedAt = Date.now()
          resolve()
        })
      }),
    }
    jobs.set(id, record)
    return info
  }

  const list = (): readonly JobInfo[] => [...jobs.values()].map((record) => ({ ...record.info }))

  const startTool: ToolDefinition = {
    name: 'job_start',
    description: 'Start a shell command as a background job and return its id.',
    parameters: {
      type: 'object',
      properties: { command: { type: 'string', description: 'Command line to run in the working directory.' } },
      required: ['command'],
      additionalProperties: false,
    },
    execute: async (input): Promise<ToolResult> => {
      if (typeof input !== 'object' || input === null) throw new Error('input must be an object')
      const command = (input as Record<string, unknown>).command
      if (typeof command !== 'string' || command.trim().length === 0) throw new Error('"command" must be a non-empty string')
      const info = await start(command)
      return { content: JSON.stringify(info, null, 2) }
    },
  }

  const listTool: ToolDefinition = {
    name: 'job_list',
    description: 'List background jobs and their status.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    execute: (): ToolResult => ({ content: JSON.stringify(list(), null, 2) }),
  }

  const outputTool: ToolDefinition = {
    name: 'job_output',
    description: 'Read the accumulated output of a background job.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Job id from job_start or job_list.' },
        tail: { type: 'number', description: 'Optional number of trailing characters.' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    execute: (input): ToolResult => {
      if (typeof input !== 'object' || input === null) throw new Error('input must be an object')
      const value = input as Record<string, unknown>
      if (typeof value.id !== 'string') throw new Error('"id" must be a string')
      const record = jobs.get(value.id)
      if (record === undefined) throw new Error(`unknown job "${value.id}"`)
      const tail = typeof value.tail === 'number' && Number.isInteger(value.tail) && value.tail > 0
        ? value.tail
        : undefined
      const output = tail === undefined ? record.output : record.output.slice(-tail)
      return {
        content: `${record.info.status}${record.info.exitCode === undefined ? '' : ` (exit ${record.info.exitCode})`}\n${output}${record.truncated ? '\n[truncated]' : ''}`,
      }
    },
  }

  const killTool: ToolDefinition = {
    name: 'job_kill',
    description: 'Kill a running background job.',
    parameters: {
      type: 'object',
      properties: { id: { type: 'string', description: 'Job id.' } },
      required: ['id'],
      additionalProperties: false,
    },
    execute: async (input): Promise<ToolResult> => {
      if (typeof input !== 'object' || input === null) throw new Error('input must be an object')
      const id = (input as Record<string, unknown>).id
      if (typeof id !== 'string') throw new Error('"id" must be a string')
      const record = jobs.get(id)
      if (record === undefined) throw new Error(`unknown job "${id}"`)
      if (record.info.status === 'running') record.child.kill()
      await record.wait
      return { content: `job "${id}" is ${record.info.status}` }
    },
  }

  for (const tool of [startTool, listTool, outputTool, killTool]) disposers.push(ctx.tools.declare(tool))
  return () => {
    for (const dispose of disposers.splice(0)) dispose()
    for (const record of jobs.values()) record.child.kill()
  }
}
