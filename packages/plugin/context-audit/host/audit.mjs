/**
 * context-audit 插件的只读投影。
 *
 * 从 record 事件算出每一步的上下文构成、缓存结构与真实缓存回执。不写 record、
 * 不调用模型；缓存结构是相邻请求前缀的估算，不是供应商回执。输入是宿主传给
 * record-view 的事件切片，由插件自己的工具与 UI 共用同一份结果形状。
 */
import { createHash } from 'node:crypto'

const asRecord = (value) => (typeof value === 'object' && value !== null ? value : {})
const shortHash = (value) => createHash('sha1').update(String(value)).digest('hex').slice(0, 12)

/** 字符级 token 估算：ASCII 每 4 字符 1 token，其余每字符 1 token（与宿主估算同口径）。 */
function estimateTextTokens(text) {
  let ascii = 0
  let other = 0
  for (const char of String(text ?? '')) {
    if ((char.codePointAt(0) ?? 0) < 128) ascii += 1
    else other += 1
  }
  return Math.ceil(ascii / 4) + other
}

function contentText(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map((block) => {
      if (typeof block === 'string') return block
      const item = asRecord(block)
      if (item.type === 'text' && typeof item.text === 'string') return item.text
      if (item.type === 'image') return '[image]'
      return JSON.stringify(block)
    }).join('\n')
  }
  if (content == null) return ''
  return JSON.stringify(content)
}

/** 估算的分项与总数都来自请求头，缺失时不推算。 */
function requestEstimate({ data: { estimate }, seq }) {
  if (!estimate || ![estimate.text, estimate.files, estimate.tools, estimate.images].every(
    (count) => Number.isFinite(count) && count >= 0,
  ) || estimate.total !== estimate.text + estimate.files + estimate.tools + estimate.images) {
    throw new Error(`request/header at seq ${seq} has a missing or inconsistent estimate`)
  }
  return estimate
}

/** record 的输入总量已经包含缓存读写，两者合计不超过输入。 */
function extractCacheUsage({ cacheReadTokens, cacheWriteTokens, inputTokens }) {
  if (cacheReadTokens === undefined && cacheWriteTokens === undefined) return null
  const readTokens = Math.min(cacheReadTokens ?? 0, inputTokens)
  const writeTokens = Math.min(cacheWriteTokens ?? 0, inputTokens - readTokens)
  return { readTokens, writeTokens, inputTokens }
}

function diffBlocks(beforeBlocks, afterBlocks) {
  const beforeMap = new Map(beforeBlocks.map((block) => [block.name, block.hash]))
  const afterMap = new Map(afterBlocks.map((block) => [block.name, block.hash]))
  const added = []
  const removed = []
  const changed = []
  for (const [name, hash] of afterMap) {
    if (!beforeMap.has(name)) added.push(name)
    else if (beforeMap.get(name) !== hash) changed.push(name)
  }
  for (const name of beforeMap.keys()) {
    if (!afterMap.has(name)) removed.push(name)
  }
  return { added, removed, changed }
}

export function buildContextAudit(events, sessionId) {
  const steps = []
  const turns = []
  const calledTools = new Set()
  let currentTurn = null
  let openStep = null
  let latestSnapshot = null
  let pending = { prune: 0, checkpoint: 0 }
  let unknownUsageAttempts = 0

  const ensureTurn = (time) => {
    if (currentTurn === null) {
      currentTurn = { turn: turns.length + 1, input: '', startTime: time, endTime: null, outcome: null, compactions: { prune: 0, checkpoint: 0 } }
      turns.push(currentTurn)
    }
    return currentTurn
  }

  for (const event of events) {
    const data = asRecord(event.data)
    if (event.type === 'turn/start') {
      currentTurn = { turn: turns.length + 1, input: typeof data.input === 'string' ? data.input : '', startTime: event.time, endTime: null, outcome: null, compactions: { prune: 0, checkpoint: 0 } }
      turns.push(currentTurn)
      openStep = null
      pending = { prune: 0, checkpoint: 0 }
      continue
    }
    if (event.type === 'request/header') {
      const turn = ensureTurn(event.time)
      const step = {
        id: `${turn.turn}:${data.step}`,
        turn: turn.turn,
        step: data.step,
        seq: event.seq,
        time: event.time,
        provider: data.provider,
        model: data.model,
        reasoningEffort: data.reasoningEffort ?? null,
        estimate: requestEstimate(event),
        contextWindow: typeof data.contextWindow === 'number' && data.contextWindow > 0 ? data.contextWindow : null,
        compactions: { ...pending },
        systemTokens: null,
        systemHash: null,
        toolsHash: null,
        sections: [],
        schemas: [],
        toolCalls: 0,
        toolNames: [],
        toolOutputTokens: 0,
        attempts: 0,
        inputTokens: 0,
        outputTokens: 0,
        hasUsage: false,
        durationMs: null,
        outcomes: [],
        cacheReceipt: { receivedCalls: 0, readTokens: 0, writeTokens: 0, inputTokens: 0 },
      }
      pending = { prune: 0, checkpoint: 0 }
      openStep = step
      steps.push(step)
      continue
    }
    if (event.type === 'request/snapshot') {
      if (data.snapshot !== undefined) latestSnapshot = data
      else if (data.hash !== latestSnapshot?.hash) throw new Error(`request/snapshot at seq ${event.seq} has no matching snapshot`)
      if (latestSnapshot !== null && openStep !== null) {
        const { system, tools: rawSchemas, context } = latestSnapshot.snapshot
        const systemTokens = estimateTextTokens(system)
        if (systemTokens > openStep.estimate.text) {
          throw new Error(`request/snapshot at seq ${event.seq} exceeds the request/header text estimate`)
        }
        const sections = context.sections.map(({ name, order, text }) => ({
          name, order, tokens: estimateTextTokens(text), hash: shortHash(text),
        })).sort((a, b) => a.order - b.order)
        const schemas = rawSchemas.map(({ name, description, parameters }) => {
          const payload = JSON.stringify({ name, description, parameters })
          return { name, tokens: estimateTextTokens(payload), hash: shortHash(payload) }
        })
        openStep.systemTokens = systemTokens
        openStep.systemHash = shortHash(system)
        openStep.toolsHash = shortHash(JSON.stringify(rawSchemas))
        openStep.sections = sections
        openStep.schemas = schemas
      }
      continue
    }
    if (event.type === 'assistant/attempt') {
      if (openStep !== null) {
        openStep.attempts += 1
        openStep.outcomes.push(typeof data.outcome === 'string' ? data.outcome : 'unknown')
        if (!Number.isFinite(data.durationMs)) openStep.durationMs = null
        else if (openStep.attempts === 1) openStep.durationMs = data.durationMs
        else if (openStep.durationMs !== null) openStep.durationMs += data.durationMs
        const usage = asRecord(data.usage)
        if (typeof usage.inputTokens === 'number' && Number.isFinite(usage.inputTokens)
          && typeof usage.outputTokens === 'number' && Number.isFinite(usage.outputTokens)) {
          openStep.inputTokens += usage.inputTokens
          openStep.outputTokens += usage.outputTokens
          openStep.hasUsage = true
          const receipt = extractCacheUsage(usage)
          if (receipt !== null) {
            openStep.cacheReceipt.receivedCalls += 1
            openStep.cacheReceipt.readTokens += receipt.readTokens
            openStep.cacheReceipt.writeTokens += receipt.writeTokens
            openStep.cacheReceipt.inputTokens += receipt.inputTokens
          }
        } else {
          unknownUsageAttempts += 1
        }
      }
      continue
    }
    if (event.type === 'tool/call') {
      const { name } = data
      calledTools.add(name)
      if (openStep !== null) {
        openStep.toolCalls += 1
        if (!openStep.toolNames.includes(name)) openStep.toolNames.push(name)
      }
      continue
    }
    if (event.type === 'tool/result') {
      if (openStep !== null) openStep.toolOutputTokens += estimateTextTokens(contentText(data.content))
      continue
    }
    if (event.type === 'compaction/prune' || event.type === 'compaction/checkpoint') {
      const kind = event.type === 'compaction/prune' ? 'prune' : 'checkpoint'
      pending[kind] += 1
      if (currentTurn !== null) currentTurn.compactions[kind] += 1
      continue
    }
    if (event.type === 'turn/end') {
      const turn = ensureTurn(event.time)
      turn.endTime = event.time
      turn.outcome = typeof data.outcome === 'string' ? data.outcome : null
      currentTurn = null
      openStep = null
    }
  }

  // 相邻请求的缓存结构：工具声明 → 系统提示（按 section 顺序）→ 对话历史。
  let structureVersion = 0
  let lastStructureKey = null
  const cacheSteps = steps.map((step, index) => {
    const prev = index > 0 ? steps[index - 1] : null
    const structureKey = `${step.toolsHash}|${step.systemHash}`
    if (step.systemTokens !== null && structureKey !== lastStructureKey) {
      structureVersion += 1
      lastStructureKey = structureKey
    }
    // 动态注入属于消息。快照还没到时只有整项文本，不能拆出系统部分。
    const composition = [
      ...(step.systemTokens === null ? [] : [{ key: 'system', tokens: step.systemTokens }]),
      { key: 'tools', tokens: step.estimate.tools },
      { key: 'conversation', tokens: step.estimate.text - (step.systemTokens ?? 0) },
      { key: 'files', tokens: step.estimate.files },
      { key: 'images', tokens: step.estimate.images },
    ]
    const fixedTokens = step.systemTokens === null ? null : step.systemTokens + step.estimate.tools
    let cache
    if (step.systemTokens === null || prev?.systemTokens === null) {
      cache = {
        status: 'unknown', primary: 'unknown', reasons: [], culprit: null,
        reuseTokens: null, recomputeTokens: null, reuseRatio: null, lostTokens: null,
        changedTools: { added: [], removed: [], changed: [] },
        changedSections: { added: [], removed: [], changed: [] },
      }
    } else if (prev === null) {
      cache = {
        status: 'cold', primary: 'cold', reasons: ['cold'], culprit: '冷启动',
        reuseTokens: 0, recomputeTokens: step.estimate.total, reuseRatio: 0, lostTokens: 0,
        changedTools: { added: [], removed: [], changed: [] },
        changedSections: { added: [], removed: [], changed: [] },
      }
    } else {
      const toolsChanged = step.toolsHash !== prev.toolsHash
      const systemChanged = step.systemHash !== prev.systemHash
      const compactionHappened = step.compactions.prune + step.compactions.checkpoint > 0
      const reasons = []
      if (toolsChanged) reasons.push('tools')
      if (systemChanged) reasons.push('system')
      if (compactionHappened) reasons.push('compaction')

      let stableSystemTokens = 0
      let firstChangedSection = null
      if (systemChanged) {
        const maxSections = Math.max(prev.sections.length, step.sections.length)
        for (let i = 0; i < maxSections; i += 1) {
          const before = prev.sections[i]
          const current = step.sections[i]
          if (!before || !current || before.name !== current.name || before.hash !== current.hash) {
            firstChangedSection = current?.name ?? before?.name ?? null
            break
          }
          stableSystemTokens += current.tokens
        }
      }

      let primary = 'none'
      let reuseTokens = prev.estimate.total
      if (toolsChanged) {
        primary = 'tools'
        reuseTokens = 0
      } else {
        if (systemChanged) {
          primary = 'system'
          reuseTokens = step.estimate.tools + stableSystemTokens
        }
        if (compactionHappened) {
          const floor = step.estimate.tools + step.systemTokens
          if (primary === 'none') {
            primary = 'compaction'
            reuseTokens = floor
          } else {
            reuseTokens = Math.min(reuseTokens, floor)
          }
        }
      }
      reuseTokens = Math.min(reuseTokens, step.estimate.total)
      const lostTokens = Math.max(0, prev.estimate.total - reuseTokens)
      const culprit = primary === 'tools'
        ? '工具声明（整包）'
        : primary === 'system'
          ? (firstChangedSection ?? '系统提示')
          : primary === 'compaction'
            ? '压缩改写（对话历史）'
            : null
      cache = {
        status: reasons.length === 0 ? 'reuse' : 'break',
        primary,
        reasons,
        culprit,
        reuseTokens,
        recomputeTokens: Math.max(0, step.estimate.total - reuseTokens),
        reuseRatio: step.estimate.total > 0 ? reuseTokens / step.estimate.total : 0,
        lostTokens: reasons.length === 0 ? 0 : lostTokens,
        changedTools: toolsChanged ? diffBlocks(prev.schemas, step.schemas) : { added: [], removed: [], changed: [] },
        changedSections: systemChanged ? diffBlocks(prev.sections, step.sections) : { added: [], removed: [], changed: [] },
      }
    }

    return {
      id: step.id,
      turn: step.turn,
      step: step.step,
      seq: step.seq,
      time: step.time,
      provider: step.provider,
      model: step.model,
      reasoningEffort: step.reasoningEffort,
      total: step.estimate.total,
      unknownImages: step.estimate.unknownImages,
      contextWindow: step.contextWindow,
      ratio: step.contextWindow !== null ? step.estimate.total / step.contextWindow : null,
      fixedTokens,
      fixedShare: fixedTokens !== null && step.estimate.total > 0 ? fixedTokens / step.estimate.total : null,
      composition,
      sections: step.sections.map((section) => ({
        ...section,
        share: step.systemTokens > 0 ? section.tokens / step.systemTokens : null,
      })),
      schemas: step.schemas,
      systemHash: step.systemHash,
      toolsHash: step.toolsHash,
      compactions: step.compactions,
      toolCalls: step.toolCalls,
      toolNames: step.toolNames,
      toolOutputTokens: step.toolOutputTokens,
      attempts: step.attempts,
      inputTokens: step.hasUsage ? step.inputTokens : null,
      outputTokens: step.hasUsage ? step.outputTokens : null,
      durationMs: step.durationMs,
      outcomes: step.outcomes,
      structureVersion: step.systemTokens === null ? null : structureVersion,
      cache,
      cacheReceipt: {
        calls: step.attempts,
        ...step.cacheReceipt,
        hitRate: step.cacheReceipt.inputTokens > 0 ? step.cacheReceipt.readTokens / step.cacheReceipt.inputTokens : null,
        received: step.cacheReceipt.receivedCalls > 0,
      },
    }
  })

  const breakSteps = cacheSteps.filter((step) => step.cache.status === 'break')
  const breakByReason = { tools: 0, system: 0, compaction: 0 }
  const stepsWithReason = { tools: 0, system: 0, compaction: 0 }
  const culpritMap = new Map()
  for (const step of breakSteps) {
    const primary = step.cache.primary
    if (primary in breakByReason) breakByReason[primary] += 1
    for (const reason of step.cache.reasons) {
      if (reason in stepsWithReason) stepsWithReason[reason] += 1
    }
    const culprit = step.cache.culprit
    if (culprit !== null) {
      const entry = culpritMap.get(culprit) ?? { name: culprit, kind: primary, steps: 0, lostTokens: 0, exampleStep: step.id }
      entry.steps += 1
      entry.lostTokens += step.cache.lostTokens
      culpritMap.set(culprit, entry)
    }
  }

  const sectionMap = new Map()
  for (let index = 0; index < cacheSteps.length; index += 1) {
    const step = cacheSteps[index]
    if (step.systemHash === null) continue
    const prev = index > 0 && cacheSteps[index - 1].systemHash !== null ? cacheSteps[index - 1] : null
    for (const section of step.sections) {
      const entry = sectionMap.get(section.name) ?? {
        name: section.name, presentSteps: 0, addedSteps: 0, changedSteps: 0, removedSteps: 0, totalTokens: 0, maxTokens: 0,
      }
      entry.presentSteps += 1
      entry.totalTokens += section.tokens
      entry.maxTokens = Math.max(entry.maxTokens, section.tokens)
      if (prev !== null) {
        const before = prev.sections.find((candidate) => candidate.name === section.name)
        if (!before) entry.addedSteps += 1
        else if (before.hash !== section.hash) entry.changedSteps += 1
      }
      sectionMap.set(section.name, entry)
    }
    if (prev !== null) {
      for (const before of prev.sections) {
        if (!step.sections.some((candidate) => candidate.name === before.name)) {
          const entry = sectionMap.get(before.name) ?? {
            name: before.name, presentSteps: 0, addedSteps: 0, changedSteps: 0, removedSteps: 0, totalTokens: 0, maxTokens: 0,
          }
          entry.removedSteps += 1
          sectionMap.set(before.name, entry)
        }
      }
    }
  }
  const sectionStats = [...sectionMap.values()]
    .map((entry) => ({ ...entry, avgTokens: entry.presentSteps > 0 ? entry.totalTokens / entry.presentSteps : 0 }))
    .sort((a, b) => b.avgTokens - a.avgTokens)

  const schemaMap = new Map()
  for (const step of cacheSteps) {
    for (const schema of step.schemas) {
      const entry = schemaMap.get(schema.name) ?? { name: schema.name, tokens: schema.tokens, declaredSteps: 0 }
      entry.tokens = Math.max(entry.tokens, schema.tokens)
      entry.declaredSteps += 1
      schemaMap.set(schema.name, entry)
    }
  }
  const unusedTools = [...schemaMap.values()]
    .filter((entry) => !calledTools.has(entry.name))
    .map((entry) => ({ ...entry, calls: 0, wastedTokens: entry.tokens * entry.declaredSteps }))
  const toolSchemaTotal = steps.reduce((sum, step) => sum + step.estimate.tools, 0)

  const totalSteps = cacheSteps.length
  const totalEstimated = cacheSteps.reduce((sum, step) => sum + step.total, 0)
  const snapshots = cacheSteps.filter((step) => step.systemHash !== null)
  const complete = snapshots.length === totalSteps && totalEstimated > 0
  const measured = cacheSteps.filter((step) => step.inputTokens !== null)
  const countVersions = (field) => snapshots.filter((step, index) => step[field] !== snapshots[index - 1]?.[field]).length

  const receiptSteps = cacheSteps.filter((step) => step.cacheReceipt.received)
  const receiptInput = receiptSteps.reduce((sum, step) => sum + step.cacheReceipt.inputTokens, 0)
  const receiptRead = receiptSteps.reduce((sum, step) => sum + step.cacheReceipt.readTokens, 0)
  const receiptWrite = receiptSteps.reduce((sum, step) => sum + step.cacheReceipt.writeTokens, 0)

  return {
    schemaVersion: 1,
    sessionId,
    generatedAt: Date.now(),
    summary: {
      turns: turns.length,
      steps: totalSteps,
      inputTokens: measured.length ? measured.reduce((sum, step) => sum + step.inputTokens, 0) : null,
      outputTokens: measured.length ? measured.reduce((sum, step) => sum + step.outputTokens, 0) : null,
      unknownUsageAttempts,
      avgFixedShare: complete ? cacheSteps.reduce((sum, step) => sum + step.fixedTokens, 0) / totalEstimated : null,
      compactions: turns.reduce((sum, turn) => sum + turn.compactions.prune + turn.compactions.checkpoint, 0),
      estimatedTokens: totalEstimated,
    },
    steps: cacheSteps,
    cache: {
      reuseSteps: cacheSteps.filter((step) => step.cache.status === 'reuse').length,
      breakSteps: breakSteps.length,
      coldSteps: cacheSteps.filter((step) => step.cache.status === 'cold').length,
      reuseRatio: complete ? cacheSteps.reduce((sum, step) => sum + step.cache.reuseTokens, 0) / totalEstimated : null,
      breakByReason,
      stepsWithReason,
      lostTokens: breakSteps.reduce((sum, step) => sum + step.cache.lostTokens, 0),
      structureVersions: structureVersion,
      toolsVersions: countVersions('toolsHash'),
      systemVersions: countVersions('systemHash'),
      culprits: [...culpritMap.values()].sort((a, b) => b.lostTokens - a.lostTokens),
    },
    realReceipts: {
      has: receiptSteps.length > 0,
      steps: receiptSteps.length,
      totalSteps,
      calls: cacheSteps.reduce((sum, step) => sum + step.cacheReceipt.receivedCalls, 0),
      totalCalls: cacheSteps.reduce((sum, step) => sum + step.cacheReceipt.calls, 0),
      readTokens: receiptRead,
      writeTokens: receiptWrite,
      inputTokens: receiptInput,
      hitRate: receiptInput > 0 ? receiptRead / receiptInput : null,
    },
    sectionStats,
    unusedTools: {
      count: unusedTools.length,
      wastedTokens: unusedTools.reduce((sum, entry) => sum + entry.wastedTokens, 0),
      perStepTokens: unusedTools.reduce((sum, entry) => sum + entry.tokens, 0),
      toolSchemaTotal,
      top: unusedTools.sort((a, b) => b.wastedTokens - a.wastedTokens).slice(0, 12),
    },
    dynamicSections: sectionStats
      .filter((entry) => entry.changedSteps + entry.addedSteps + entry.removedSteps > totalSteps * 0.5)
      .map((entry) => entry.name),
  }
}
