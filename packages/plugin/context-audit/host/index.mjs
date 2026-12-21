/**
 * 上下文与用量插件：只读工具、record 视图和可呈现状态。
 *
 * 视图从宿主交给 recordViews 的事件切片现算，不落新状态、不改 record。UI 与
 * 工具读同一份 buildContextAudit 结果；工具返回紧凑 JSON。
 */
import { buildContextAudit } from './audit.mjs'

/** 把输入收窄成已知字段；未知 view 不猜，直接拒绝。 */
function readArgs(input) {
  if (typeof input !== 'object' || input === null) return {}
  const args = input
  if (args.view !== undefined && args.view !== 'summary' && args.view !== 'step') {
    throw new Error('view 只接受 summary 或 step')
  }
  return {
    view: args.view === 'step' ? 'step' : 'summary',
    stepId: typeof args.stepId === 'string' && args.stepId !== '' ? args.stepId : undefined,
  }
}

function summarize(audit) {
  const topBreaks = audit.steps
    .filter((step) => step.cache.status === 'break')
    .slice()
    .sort((a, b) => b.cache.lostTokens - a.cache.lostTokens)
    .slice(0, 5)
    .map((step) => ({
      stepId: step.id,
      turn: step.turn,
      step: step.step,
      primary: step.cache.primary,
      culprit: step.cache.culprit,
      lostTokens: step.cache.lostTokens,
      changedSections: step.cache.changedSections,
      changedTools: step.cache.changedTools,
      compactions: step.compactions,
      evidenceSeq: step.seq,
    }))
  return {
    sessionId: audit.sessionId,
    schemaVersion: audit.schemaVersion,
    scope: {
      turns: audit.summary.turns,
      steps: audit.summary.steps,
      note: '上下文构成是估算；缓存是相邻请求前缀结构估算，不是供应商回执',
    },
    numbers: {
      inputTokens: audit.summary.inputTokens,
      outputTokens: audit.summary.outputTokens,
      avgFixedShare: audit.summary.avgFixedShare,
      estimatedTokens: audit.summary.estimatedTokens,
      compactions: audit.summary.compactions,
      unknownUsageAttempts: audit.summary.unknownUsageAttempts,
    },
    cache: {
      reuseRatio: audit.cache.reuseRatio,
      breakSteps: audit.cache.breakSteps,
      stepsWithReason: audit.cache.stepsWithReason,
      lostTokens: audit.cache.lostTokens,
      systemVersions: audit.cache.systemVersions,
      toolsVersions: audit.cache.toolsVersions,
      culprits: audit.cache.culprits,
    },
    realCacheReceipts: audit.realReceipts,
    unusedTools: {
      count: audit.unusedTools.count,
      wastedTokens: audit.unusedTools.wastedTokens,
      perStepTokens: audit.unusedTools.perStepTokens,
      top: audit.unusedTools.top.slice(0, 5),
    },
    dynamicSections: audit.dynamicSections,
    topBreaks,
    sections: audit.sectionStats.slice(0, 6).map((section) => ({
      name: section.name,
      avgTokens: section.avgTokens,
      changedSteps: section.changedSteps,
      addedSteps: section.addedSteps,
      removedSteps: section.removedSteps,
    })),
  }
}

export function apply(ctx) {
  ctx.effect(
    () => ctx.recordViews.register('context-audit', (events, request) => buildContextAudit(events, request.sessionId)),
    'context-audit: record view',
  )
  // 独立宿主可以只装工具和视图。上屏状态随插件作用域一起登记、撤回。
  const present = ctx.get('present')
  if (present !== undefined) {
    ctx.effect(() => present.registerOwner({
      state: 'plugin:context-audit',
      title: '上下文与用量',
      forms: ['inline', 'focused'],
      lifetime: 'session',
      inspect({ record }) {
        const hasContent = record !== undefined && record.events().some((event) =>
          event.type === 'request/header' || event.type === 'assistant/attempt')
        return { hasContent }
      },
    }), 'context-audit: present owner')
  }
  return ctx.tools.declare({
    name: 'context_audit',
    description: '只读查看当前会话的上下文审计。view=summary 返回估算与缓存结构的摘要、主要断点与未调用工具；view=step 加 stepId（如 3:6）返回那一步的构成、分块与缓存结构。缓存是结构估算，不是供应商回执。',
    parameters: {
      type: 'object',
      properties: {
        view: { type: 'string', enum: ['summary', 'step'], description: 'summary=会话摘要，step=单步明细' },
        stepId: { type: 'string', description: 'view=step 时必填，即“轮:步”，例如 3:6' },
      },
      additionalProperties: false,
    },
    execute(input, context) {
      let args
      try {
        args = readArgs(input)
      } catch (error) {
        return { content: 'context_audit: ' + (error instanceof Error ? error.message : String(error)), isError: true }
      }
      const sessionId = context.agent?.sessionId
      if (typeof sessionId !== 'string' || sessionId === '') {
        return { content: 'context_audit: 当前 agent 没有绑定会话', isError: true }
      }
      const record = ctx.records.get(sessionId)
      if (record === undefined) {
        return { content: 'context_audit: 当前会话没有打开的 record：' + sessionId, isError: true }
      }
      let audit
      try {
        audit = buildContextAudit(record.events(), sessionId)
      } catch (error) {
        return { content: 'context_audit: 投影失败：' + (error instanceof Error ? error.message : String(error)), isError: true }
      }
      if (args.view === 'summary') {
        return { content: JSON.stringify(summarize(audit)) }
      }
      if (args.stepId === undefined) {
        return { content: 'context_audit: view=step 需要 stepId（例如 3:6）', isError: true }
      }
      const step = audit.steps.find((item) => item.id === args.stepId)
      if (step === undefined) {
        return {
          content: 'context_audit: 没有这一步 ' + args.stepId + '；会话共 ' + audit.steps.length + ' 步，stepId 形如 轮:步',
          isError: true,
        }
      }
      return {
        content: JSON.stringify({
          sessionId: audit.sessionId,
          step: {
            id: step.id,
            turn: step.turn,
            step: step.step,
            seq: step.seq,
            model: step.model,
            total: step.total,
            unknownImages: step.unknownImages,
            contextWindow: step.contextWindow,
            composition: step.composition,
            sections: step.sections,
            cache: step.cache,
            cacheReceipt: step.cacheReceipt,
            attempts: step.attempts,
            inputTokens: step.inputTokens,
            outputTokens: step.outputTokens,
            toolCalls: step.toolCalls,
            compactions: step.compactions,
            outcomes: step.outcomes,
            durationMs: step.durationMs,
          },
        }),
      }
    },
  })
}
