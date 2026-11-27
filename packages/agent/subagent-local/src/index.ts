/**
 * 本地 subagent provider：为一次委派创建独立 record、子 agent 与父 scope 链。
 *
 * 子 agent 与父共享模型 route，但拥有自己的 record 与工具 scope；结果取子
 * record 最后一条 assistant 文本。record 是临时的，child 销毁后从内存移除。
 *
 * @module @new-harness/subagent-local
 */

import { brandString } from '@new-harness/brand'
import type { Context } from 'cordis'
import type { ModelRoute } from '@new-harness/llm'
import type { RecordId } from '@new-harness/record'
import { ScopedTools } from '@new-harness/tools'
import { scopeOf } from '@new-harness/scope'
import { getPreset } from '@new-harness/preset'
import { READ_ONLY_TOOLS } from '@new-harness/tool-policy'
import { createApprovalPolicy } from '@new-harness/approval-policy'
import { SandboxDeniedError } from '@new-harness/sandbox'
import { resolve, sep } from 'node:path'
import '@new-harness/session-persistence-jsonl'
import type { OpenedSession } from '@new-harness/session-persistence-jsonl'
import type {
  SubagentProvider,
  SubagentProviderRequest,
  SubagentProviderRun,
} from '@new-harness/subagent'

/** `LocalSubagentProvider` 的选项。 */
export interface LocalSubagentOptions {
  /** 子 agent 使用的模型 route。 */
  readonly route: ModelRoute
  /** 子 agent 单轮最大步数。 */
  readonly maxSteps?: number
  /** harness home；用于加载 preset。 */
  readonly home: string
  /** 工作目录根；per-agent sandbox 使用。 */
  readonly root: string
  /** 是否把子会话写入 JSONL；默认 true。 */
  readonly persist?: boolean
}

/** 本地 subagent provider。 */
export class LocalSubagentProvider implements SubagentProvider {
  /** provider 名。 */
  readonly name = 'local'
  private readonly ctx: Context
  private readonly options: LocalSubagentOptions

  /**
   * @param ctx - harness context。
   * @param options - 模型 route 与步数。
   */
  constructor(ctx: Context, options: LocalSubagentOptions) {
    this.ctx = ctx
    this.options = options
  }

  /**
   * 创建子 agent 并投递初始任务。
   * @param request - 父 agent、任务与深度。
   * @returns 子 agent 句柄与结果。
   */
  async start(request: SubagentProviderRequest): Promise<SubagentProviderRun> {
    const parentScope = scopeOf(request.parent.ctx)
    const parentKeys: string[] = []
    let cursor = parentScope
    while (cursor !== undefined) {
      parentKeys.unshift(cursor.key)
      cursor = cursor.parent
    }
    const persistence = (() => {
      try {
        return this.ctx.sessionPersistence
      } catch {
        return undefined
      }
    })()
    let opened: OpenedSession | undefined
    if (this.options.persist !== false && persistence !== undefined) {
      const session = await persistence.open()
      await persistence.updateMeta(session.sessionId, {
        title: `subagent ${request.label ?? request.prompt.slice(0, 40)}`,
        ...(request.parentSessionId === undefined ? {} : { parent: request.parentSessionId }),
        ...(request.preset === undefined ? {} : { preset: request.preset }),
      })
    }
    const preset = request.preset === undefined ? undefined : await getPreset(this.options.home, request.preset)
    const record = opened?.record ?? this.ctx.records.spawn([], {})
    const child = await this.ctx.agents.create({
      ...(parentScope === undefined ? {} : { parent: parentScope }),
      setup: (agentCtx, created) => {
        const key = scopeOf(agentCtx)?.key ?? String(created.id)
        const scoped = new ScopedTools(this.ctx.tools, key, parentKeys)
        ;(created as typeof created & { scopedTools?: ScopedTools }).scopedTools = scoped
        if (preset?.sandboxDeny !== undefined && preset.sandboxDeny.length > 0) {
          const root = resolve(this.options.root)
          ;(created as typeof created & { scopedSandbox?: { prepare(request: { command: string; cwd: string }): Promise<{ command: string; cwd: string }> } }).scopedSandbox = {
            prepare: async (request) => {
              const cwd = resolve(request.cwd)
              if (cwd !== root && !cwd.startsWith(root + sep)) {
                throw new SandboxDeniedError(`cwd "${request.cwd}" escapes the sandbox root`)
              }
              for (const pattern of preset.sandboxDeny ?? []) {
                if (pattern.length > 0 && request.command.includes(pattern)) {
                  throw new SandboxDeniedError(`command denied by sandbox: contains "${pattern}"`)
                }
              }
              return { command: request.command, cwd }
            },
          }
        }
        if (preset?.approval !== undefined) {
          const policy = createApprovalPolicy({
            ...(preset.approval.allow === undefined ? {} : { allow: preset.approval.allow.map((pattern) => new RegExp(pattern)) }),
            ...(preset.approval.deny === undefined ? {} : { deny: preset.approval.deny.map((pattern) => new RegExp(pattern)) }),
            fallback: 'ask',
          })
          ;(created as typeof created & { scopedApproval?: { decide(request: { command: string }): Promise<boolean> } }).scopedApproval = {
            decide: async (request) => {
              const decision = policy.decide(request.command)
              if (decision === 'allow') return true
              if (decision === 'deny') return false
              try {
                return await this.ctx.approval.decide({ kind: 'command', command: request.command, cwd: '' })
              } catch {
                return false
              }
            },
          }
        }
        if (preset?.readOnly === true) {
          scoped.restrict({ allow: READ_ONLY_TOOLS })
        }
        if (preset?.tools !== undefined) {
          const fallback = preset.tools.fallback ?? 'deny'
          if (fallback === 'allow') {
            if (preset.tools.deny !== undefined) scoped.restrict({ deny: preset.tools.deny })
          } else {
            scoped.restrict({
              allow: preset.tools.allow ?? [],
              ...(preset.tools.deny === undefined ? {} : { deny: preset.tools.deny }),
            })
          }
        }
      },
      driver: {
        record: record.id,
        route: {
          provider: request.route?.provider ?? preset?.provider ?? this.options.route.provider,
          model: request.route?.model ?? preset?.model ?? this.options.route.model,
        },
        ...(preset?.content === undefined ? {} : { systemPrompt: preset.content }),
        ...((preset?.maxSteps ?? this.options.maxSteps) === undefined
          ? {}
          : { maxSteps: preset?.maxSteps ?? this.options.maxSteps }),
        scopeParents: parentKeys,
      },
    })
    const readResult = () => {
      const last = record.deriveMessages().at(-1)
      const content = typeof last?.content === 'string' ? last.content : ''
      return {
        childId: child.agent.id,
        ...(opened === undefined ? {} : { sessionId: opened.sessionId }),
        content,
      }
    }
    child.agent.ctx.effect(() => () => {
      void persistence?.flush()
      this.ctx.records.remove(brandString<RecordId>(record.id))
    }, 'subagent-local.record')
    child.send({ content: request.prompt, source: 'parent' })
    const result = child.whenIdle().then(readResult)
    const send = async (content: string) => {
      child.send({ content, source: 'parent' })
      await child.whenIdle()
      return readResult()
    }
    return { child, result, send }
  }
}
