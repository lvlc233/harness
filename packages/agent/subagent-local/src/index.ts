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
import { DEFAULT_MODE_ID, loadMode } from '@new-harness/mode'
import type { RecordId } from '@new-harness/record'
import { ScopedTools } from '@new-harness/tools'
import { scopeOf } from '@new-harness/scope'
import type { OpenedSession } from '@new-harness/session-persistence'
import type {
  SubagentProvider,
  SubagentProviderRequest,
  SubagentProviderRun,
} from '@new-harness/subagent'

/** `LocalSubagentProvider` 的选项。 */
export interface LocalSubagentOptions {
  /** 子 agent 使用的模型 route。 */
  readonly route: ModelRoute
  /** harness home。 */
  readonly home: string
  /** 工作目录根；per-agent sandbox 使用。 */
  readonly root: string
  /**
   * 子 agent 缺省的 Agent 模式 id。
   *
   * 委派请求自己给了 `mode` 时以请求为准；两者都没有时按内置 `react` 运行。
   * 模式按 home 解析（`<home>/modes/<id>.md` 覆盖内置），未知 id 让这次委派失败。
   */
  readonly defaultMode?: string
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
    // 模式按 home 解析：请求显式给了 id 就用它，否则用 provider 的缺省；都没有
    // 时与装配层同一缺省（内置 react）。解析失败直接让这次委派失败。
    const modeId = request.mode ?? this.options.defaultMode ?? DEFAULT_MODE_ID
    const mode = await loadMode(this.options.home, modeId)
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
      opened = await persistence.open()
      await persistence.updateMeta(opened.sessionId, {
        title: `subagent ${request.label ?? request.prompt.slice(0, 40)}`,
        mode: mode.id,
        ...(request.parentSessionId === undefined ? {} : { parent: request.parentSessionId }),
      })
    }
    const record = opened?.record ?? this.ctx.records.spawn([], {})
    const child = await this.ctx.agents.create({
      ...(parentScope === undefined ? {} : { parent: parentScope }),
      setup: (agentCtx, created) => {
        const key = scopeOf(agentCtx)?.key ?? String(created.id)
        const scoped = new ScopedTools(this.ctx.tools, key, parentKeys)
        ;(created as typeof created & { scopedTools?: ScopedTools }).scopedTools = scoped
      },
      driver: {
        record: record.id,
        // 子 agent 跑在解析出的模式上；模式自己不会选择模型，route 仍然在这里给。
        mode,
        route: {
          provider: request.route?.provider ?? this.options.route.provider,
          model: request.route?.model ?? this.options.route.model,
        },
        ...(mode.prompt === undefined ? {} : { systemPrompt: mode.prompt }),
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
