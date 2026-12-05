/**
 * 轨迹 tab 的纯逻辑契约：树压平、phase/node 缺失不伪造、进行中不显示耗时、
 * 选中详情、空/失败/加载状态与按 id 查找。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { defaultSelection, detailOf, findSpan, flattenTrace, timingOf, traceViewState } from '../src/trace.ts'
import type {
  HarnessTraceModel,
  HarnessTracePayload,
  HarnessTraceStep,
  HarnessTraceTool,
  HarnessTraceTurn,
} from '../../core/src/harness-runtime.ts'

/** 公共 span 字段。 */
function base(id: string, kind: HarnessTraceStep['kind'], extra: Record<string, unknown> = {}) {
  return {
    id,
    name: id,
    kind,
    startSeq: 1,
    startAt: 1_000,
    endAt: 2_000,
    durationMs: 1_000,
    status: 'ok' as const,
    attributes: {},
    ...extra,
  }
}

/**
 * 造一个 model span。
 * @param id - id。
 * @param extra - 覆盖字段。
 * @returns model span。
 */
function model(id: string, extra: Partial<HarnessTraceModel> = {}): HarnessTraceModel {
  return { ...base(id, 'model'), kind: 'model', ...extra } as HarnessTraceModel
}

/**
 * 造一个 tool span。
 * @param id - id。
 * @param extra - 覆盖字段。
 * @returns tool span。
 */
function tool(id: string, extra: Partial<HarnessTraceTool> = {}): HarnessTraceTool {
  return { ...base(id, 'tool'), kind: 'tool', ...extra } as HarnessTraceTool
}

/**
 * 造一个 step。
 * @param id - id。
 * @param extra - 覆盖字段。
 * @returns step。
 */
function step(id: string, extra: Partial<HarnessTraceStep> = {}): HarnessTraceStep {
  return {
    ...base(id, 'step'),
    kind: 'step',
    step: 1,
    models: [],
    tools: [],
    ...extra,
  } as HarnessTraceStep
}

/**
 * 造一个 turn。
 * @param id - id。
 * @param extra - 覆盖字段。
 * @returns turn。
 */
function turn(id: string, extra: Partial<HarnessTraceTurn> = {}): HarnessTraceTurn {
  return {
    ...base(id, 'turn'),
    kind: 'turn',
    turn: 1,
    steps: [],
    toolCount: 0,
    modelCalls: 0,
    ...extra,
  } as HarnessTraceTurn
}

test('1) 压平顺序是 turn→step→model/tool，phase/node 缺失不填默认值', () => {
  const tree = [
    turn('turn-1', {
      steps: [
        step('step-1', { step: 1, models: [model('model-1')], tools: [tool('tool-1')] }),
        step('step-2', { step: 2, phase: 'react', node: 'act' }),
      ],
    }),
  ]
  const rows = flattenTrace(tree)
  assert.deepEqual(rows.map((row) => [row.span.id, row.depth]), [
    ['turn-1', 0],
    ['step-1', 1],
    ['model-1', 2],
    ['tool-1', 2],
    ['step-2', 1],
  ])
  assert.equal(rows[1]?.label, 'step 1')
  assert.equal(rows[4]?.label, 'step 2 · react · act')
})

test('2) 进行中只显示开始时刻，不把 elapsed 当耗时；已结束显示记录耗时', () => {
  const running = timingOf({ ...base('s', 'step'), status: 'running', durationMs: 999_999 } as HarnessTraceStep)
  assert.equal(running.kind, 'running')
  assert.match(running.label, /^开始 /)
  assert.doesNotMatch(running.label, /ms|s$/)
  const done = timingOf({ ...base('s', 'step'), durationMs: 1_500 } as HarnessTraceStep)
  assert.deepEqual(done, { kind: 'done', label: '1.5s' })
  const missing = timingOf({ ...base('s', 'step'), durationMs: -1 } as HarnessTraceStep)
  assert.equal(missing.kind, 'missing')
})

test('3) 选中详情：step 的 phase/node/模型/工具，model 错误属性可见', () => {
  const stepSpan = step('step-2', {
    step: 2,
    phase: 'think',
    node: 'plan',
    models: [model('model-1', { status: 'error', attributes: { error: 'boom' } })],
    tools: [tool('tool-1', { callId: 'c1' })],
  })
  const stepRows = detailOf(stepSpan)
  assert.equal(stepRows.find((row) => row.label === 'phase')?.value, 'think')
  assert.equal(stepRows.find((row) => row.label === 'node')?.value, 'plan')
  assert.equal(stepRows.find((row) => row.label === '工具调用')?.value, '1')
  const modelRows = detailOf(model('model-1', { status: 'error', attributes: { error: 'boom' } }))
  assert.equal(modelRows.find((row) => row.label === 'error')?.value, 'boom')
  const toolRows = detailOf(tool('tool-1', { callId: 'c1' }))
  assert.equal(toolRows.find((row) => row.label === 'callId')?.value, 'c1')
})

test('4) 空/失败/加载状态与默认选中', () => {
  assert.equal(traceViewState(undefined, undefined), 'loading')
  assert.equal(traceViewState(undefined, 'boom'), 'error')
  const empty: HarnessTracePayload = { schemaVersion: 1, sessionId: 's', trace: [] }
  assert.equal(traceViewState(empty, undefined), 'empty')
  const ready: HarnessTracePayload = { schemaVersion: 1, sessionId: 's', trace: [turn('turn-1')] }
  assert.equal(traceViewState(ready, undefined), 'ready')
  assert.equal(defaultSelection([]), undefined)
  assert.equal(defaultSelection(ready.trace)?.id, 'turn-1')
  const withStep = { ...ready, trace: [turn('turn-1', { steps: [step('step-1')] })] }
  assert.equal(defaultSelection(withStep.trace)?.id, 'step-1')
})

test('5) 按 id 可在任意层级查找 span', () => {
  const tree = [turn('turn-1', {
    steps: [step('step-1', { models: [model('model-1')], tools: [tool('tool-1')] })],
  })]
  assert.equal(findSpan(tree, 'turn-1')?.kind, 'turn')
  assert.equal(findSpan(tree, 'step-1')?.kind, 'step')
  assert.equal(findSpan(tree, 'model-1')?.kind, 'model')
  assert.equal(findSpan(tree, 'tool-1')?.kind, 'tool')
  assert.equal(findSpan(tree, 'missing'), undefined)
  assert.equal(findSpan(tree, undefined), undefined)
})
