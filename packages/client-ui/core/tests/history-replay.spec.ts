/**
 * 历史回放的契约：`/api/history` 的轮次带 `events` 时，页面用与实时相同的
 * 归约器重建工具卡、错误与 usage；老轮次没有事件时仍按 input/reply 文本回放。
 *
 * 这里只测 `harness-session` 的纯函数（`pageEventsFromTurn` / `runsFromTurns`），
 * 真实渲染由 studio 的对话表面验收覆盖。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  LiveRunReducer,
  activityFromItems,
  isHistoryTurn,
  pageEventsFromTurn,
  runsFromTurns,
} from '@new-harness/client-ui-core/harness-session'
import type { HistoryTurn } from '@new-harness/client-ui-core/harness-session'
import { attachmentsFromBlocks } from '@new-harness/client-ui-core/attachments'
import type { ImageAttachmentRef } from '@new-harness/client-ui-core/types'

/** 一轮带工具调用的正常历史：两 step，第一步读文件，第二步回答。 */
const toolTurn: HistoryTurn = {
  turn: 1,
  input: '读一下 a.ts',
  reply: '看完了',
  outcome: 'completed',
  inputTokens: 30,
  outputTokens: 8,
  events: [
    { seq: 0, time: 1_000, type: 'turn/start', data: { input: '读一下 a.ts' } },
    { seq: 1, time: 1_001, type: 'user/message', data: { content: '读一下 a.ts' } },
    { seq: 2, time: 1_002, type: 'step/start', data: { index: 1 } },
    { seq: 3, time: 1_003, type: 'request/header', data: { step: 1, provider: 'p', model: 'm-1' } },
    {
      seq: 4,
      time: 1_004,
      type: 'assistant/message',
      data: {
        content: '',
        toolCalls: [{ callId: 'c1', name: 'read', arguments: '{"path":"a.ts"}' }],
        usage: { inputTokens: 20, outputTokens: 5 },
      },
    },
    { seq: 5, time: 1_400, type: 'tool/result', data: { callId: 'c1', content: 'hello' } },
    { seq: 6, time: 1_401, type: 'assistant/message', data: { content: '看完了', usage: { inputTokens: 10, outputTokens: 3 } } },
    { seq: 7, time: 1_402, type: 'step/end', data: { index: 2, toolCalls: 0 } },
    { seq: 8, time: 1_403, type: 'turn/end', data: { steps: 2, outcome: 'completed' } },
  ],
}

test('1) 带 events 的轮次重建工具卡、助手文本与 usage', () => {
  const [run] = runsFromTurns('s1', [toolTurn])
  assert.ok(run !== undefined)
  assert.equal(run.status, 'done')
  // 模型取这一轮 request/header 里实际用的那条。
  assert.equal(run.model, 'm-1')
  assert.equal(run.prompt, '读一下 a.ts')
  assert.equal(run.createdAt, 1_000)
  assert.deepEqual(run.usage, { input: 30, output: 8 })
  assert.equal(run.contextUsed, 30)
  assert.equal(run.approvalPolicy, undefined)

  assert.deepEqual(run.items.map((item) => item.kind), ['user', 'tool', 'assistant'])

  const toolItem = run.items[1]
  assert.ok(toolItem !== undefined && toolItem.kind === 'tool')
  assert.equal(toolItem.id, 'turn-s1-1:tool:c1')
  assert.equal(toolItem.tool.label, 'read')
  assert.equal(toolItem.tool.kind, 'read')
  assert.equal(toolItem.tool.status, 'done')
  // 调用参数来自 assistant/message 的 toolCalls，结果来自配对的 tool/result。
  assert.equal(toolItem.tool.input, '{"path":"a.ts"}')
  assert.equal(toolItem.tool.output, 'hello')
  assert.equal(toolItem.tool.startedAt, 1_004)
  assert.equal(toolItem.tool.endedAt, 1_400)

  const reply = run.items[2]
  assert.ok(reply !== undefined && reply.kind === 'assistant')
  assert.equal(reply.text, '看完了')
  assert.equal(reply.streaming, false)

  // 活动列表与实时同源：不写进 RunView.activities，由 items 现算（避免重复）。
  assert.deepEqual(run.activities, [])
  assert.deepEqual(
    activityFromItems('s1', run.items).map((event) => event.kind),
    ['run', 'tool'],
  )
})

test('2) 工具结果失败与模型尝试失败都重建成错误', () => {
  const turn: HistoryTurn = {
    turn: 1,
    input: '跑一下',
    outcome: 'failed',
    events: [
      { seq: 0, time: 5_000, type: 'turn/start', data: { input: '跑一下' } },
      { seq: 1, time: 5_001, type: 'step/start', data: { index: 1 } },
      {
        seq: 2,
        time: 5_002,
        type: 'assistant/message',
        data: { content: '', toolCalls: [{ callId: 'c1', name: 'terminal', arguments: '{"command":"false"}' }] },
      },
      { seq: 3, time: 5_100, type: 'tool/result', data: { callId: 'c1', content: 'exit 1', isError: true } },
      { seq: 4, time: 5_101, type: 'assistant/attempt', data: { step: 1, outcome: 'failed', error: 'LLM_PROVIDER_FAILED: boom' } },
      { seq: 5, time: 5_102, type: 'turn/end', data: { steps: 1, outcome: 'failed' } },
    ],
  }
  const [run] = runsFromTurns('s2', [turn])
  assert.ok(run !== undefined)
  assert.equal(run.status, 'failed')

  const toolItem = run.items.find((item) => item.kind === 'tool')
  assert.ok(toolItem !== undefined && toolItem.kind === 'tool')
  assert.equal(toolItem.tool.status, 'error')
  assert.equal(toolItem.tool.meta, '失败')
  assert.equal(toolItem.tool.output, 'exit 1')

  const notice = run.items.find((item) => item.kind === 'notice')
  assert.ok(notice !== undefined && notice.kind === 'notice')
  assert.equal(notice.text, 'LLM_PROVIDER_FAILED: boom')
  assert.equal(notice.tone, 'error')
})

test('3) 取消的轮次是 stopped，取消的尝试不出错误通知', () => {
  const turn: HistoryTurn = {
    turn: 1,
    input: '取消我',
    outcome: 'cancelled',
    events: [
      { seq: 0, time: 6_000, type: 'turn/start', data: { input: '取消我' } },
      { seq: 1, time: 6_001, type: 'step/start', data: { index: 1 } },
      { seq: 2, time: 6_002, type: 'assistant/attempt', data: { step: 1, outcome: 'cancelled', error: 'aborted' } },
      { seq: 3, time: 6_003, type: 'turn/end', data: { steps: 1, outcome: 'cancelled' } },
    ],
  }
  const [run] = runsFromTurns('s3', [turn])
  assert.ok(run !== undefined)
  assert.equal(run.status, 'stopped')
  assert.deepEqual(run.items.map((item) => item.kind), ['user'])
})

test('4) 没有 events 的轮次不是合法历史：校验拒绝，重放直接报错', () => {
  const legacy = { turn: 1, input: '旧问题', reply: '旧回答', outcome: 'completed' }
  assert.equal(isHistoryTurn(legacy), false)
  assert.throws(
    () => runsFromTurns('s4', [legacy as unknown as HistoryTurn]),
    /history turn 1 must include events/,
  )
})

/** 工具返回的一张图片引用；宽高由后端写入时解析。 */
const toolImageRef: ImageAttachmentRef = {
  id: 'c'.repeat(64),
  mediaType: 'image/png',
  size: 2048,
  sha256: 'c'.repeat(64),
  name: 'shot.png',
  width: 640,
  height: 480,
}

test('5) 历史轮次把工具结果的图片块重建到工具卡附件上', () => {
  const turn: HistoryTurn = {
    turn: 1,
    input: '截个图',
    reply: '截好了',
    outcome: 'completed',
    events: [
      { seq: 0, time: 7_000, type: 'turn/start', data: { input: '截个图' } },
      { seq: 1, time: 7_001, type: 'user/message', data: { content: '截个图' } },
      { seq: 2, time: 7_002, type: 'step/start', data: { index: 1 } },
      {
        seq: 3,
        time: 7_003,
        type: 'assistant/message',
        data: {
          content: '',
          toolCalls: [{ callId: 'c1', name: 'screenshot', arguments: '{}' }],
        },
      },
      {
        seq: 4,
        time: 7_004,
        type: 'tool/result',
        data: {
          callId: 'c1',
          content: '已截图',
          blocks: [
            { type: 'text', text: '已截图' },
            { type: 'image', attachment: toolImageRef },
          ],
        },
      },
      { seq: 5, time: 7_005, type: 'turn/end', data: { steps: 1, outcome: 'completed' } },
    ],
  }
  const [run] = runsFromTurns('s5', [turn])
  assert.ok(run !== undefined)
  const toolItem = run.items.find((item) => item.kind === 'tool')
  assert.ok(toolItem !== undefined && toolItem.kind === 'tool')
  assert.equal(toolItem.tool.output, '已截图')
  assert.deepEqual(toolItem.tool.attachments, attachmentsFromBlocks([
    { type: 'image', attachment: toolImageRef },
  ]))
  assert.equal(toolItem.tool.attachments?.[0]?.ref?.width, 640)
})

test('6) 实时归约把工具结果的 attachments 挂到工具卡上；没有图片时不加字段', () => {
  const reducer = new LiveRunReducer({ scope: 'live' })
  const attachments = attachmentsFromBlocks([{ type: 'image', attachment: toolImageRef }])
  reducer.apply([
    { type: 'tool-start', callId: 'c1', name: 'screenshot' },
    { type: 'tool-result', callId: 'c1', content: '已截图', isError: false, attachments },
    { type: 'tool-start', callId: 'c2', name: 'read' },
    { type: 'tool-result', callId: 'c2', content: 'text', isError: false },
  ])
  const [withImage, plain] = reducer.items
  assert.ok(withImage !== undefined && withImage.kind === 'tool')
  assert.deepEqual(withImage.tool.attachments, attachments)
  assert.ok(plain !== undefined && plain.kind === 'tool')
  assert.equal(plain.tool.attachments, undefined)
})

test('7) `mode/decided` 跟着这一轮重放：换做法、判不成、原样接各说一句对应的话', () => {
  /** 一轮只差判定事件的历史；输入与回复固定，只看判定行。 */
  const withDecision = (decided: Record<string, unknown>): HistoryTurn => ({
    turn: 1,
    input: '看下 README',
    reply: '好',
    outcome: 'completed',
    events: [
      { seq: 0, time: 1_000, type: 'turn/start', data: { input: '看下 README' } },
      { seq: 1, time: 1_001, type: 'mode/decided', data: decided },
      { seq: 2, time: 1_002, type: 'user/message', data: { content: '看下 README' } },
      { seq: 3, time: 1_003, type: 'assistant/message', data: { content: '好' } },
      { seq: 4, time: 1_004, type: 'turn/end', data: { steps: 1, outcome: 'completed' } },
    ],
  })
  const notices = (decided: Record<string, unknown>) => {
    const [run] = runsFromTurns('s7', [withDecision(decided)])
    assert.ok(run !== undefined)
    return run.items.filter((item) => item.kind === 'notice')
  }

  // 判成别的做法并换过去：一行 info 说明理由。
  const switched = notices({ mode: 'react', active: 'react', switchedFrom: 'chat', reason: '要看文件', provider: 'p', model: 'm', ms: 30 })
  assert.equal(switched.length, 1)
  assert.equal(switched[0]?.kind, 'notice')
  assert.equal(switched[0]?.kind === 'notice' ? switched[0].text : '', '换了做法：要看文件')
  assert.equal(switched[0]?.kind === 'notice' ? switched[0].tone : '', 'info')

  // 判定本身失败：没有 mode，一行 warning 写真实原因。
  const failed = notices({ active: 'chat', error: 'timeout: 判定超过 8000 毫秒没回来' })
  assert.equal(failed.length, 1)
  assert.equal(
    failed[0]?.kind === 'notice' ? failed[0].text : '',
    '这次没法先判断，先按现在的方式接着做。（原因：timeout: 判定超过 8000 毫秒没回来）',
  )
  assert.equal(failed[0]?.kind === 'notice' ? failed[0].tone : '', 'warning')

  // 判成当前这种方式：不占行。
  assert.deepEqual(notices({ mode: 'chat', active: 'chat', reason: '就是聊天', provider: 'p', model: 'm', ms: 20 }), [])
})
