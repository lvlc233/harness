/**
 * token-meter 包的契约测试：字符级文本启发式、内容块分类、工具声明、请求累加、
 * 压力分母与回放校验。
 *
 * 全部是本地纯计算：不联网、不读文件、不构造真实请求。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  TEXT_CHARS_PER_TOKEN,
  contextPressure,
  estimateContentTokens,
  estimateMessagesTokens,
  estimateRequestTokens,
  estimateTextTokens,
  estimateToolSchemaTokens,
  measureContext,
} from '../src/index.ts'
import type { TokenEstimate } from '../src/index.ts'
import type { ResolvedChatRequest, ToolSchema } from '@new-harness/llm'
import type { RecordEvent } from '@new-harness/record'

/** 一份文件附件引用：只带 id 与展示名，不含字节。 */
/** 文件字节的绝对位置；引用带它，占位文本也带它。 */
const FILE_PATH = `/home/attachments/${'f'.repeat(64)}.md`

/** 一份文件引用；估算只看占位文本长度，不看字节。 */
const fileRef = {
  id: 'doc-1',
  mediaType: 'text/plain',
  size: 8,
  sha256: 'f'.repeat(64),
  name: 'notes.md',
  path: FILE_PATH,
} as const

/** 一张图片附件引用：估算时只看张数，不看尺寸与字节。 */
const imageRef = { id: 'img-1', mediaType: 'image/png', size: 8, sha256: 'i'.repeat(64) } as const

/** 文件块换成的占位文本：`[file notes.md at <path>]`。 */
const FILE_PLACEHOLDER = `[file notes.md at ${FILE_PATH}]`

/** 构造一条 `request/header` 事件；`extra` 用来加本包读取的可选估计字段。 */
function header(seq: number, extra: Record<string, unknown>): RecordEvent<'request/header'> {
  return {
    seq,
    time: seq,
    type: 'request/header',
    data: {
      step: extra.step ?? seq + 1,
      provider: 'stub',
      model: 'm',
      ...extra,
    } as unknown as RecordEvent<'request/header'>['data'],
  }
}

/** 一个固定工具声明，测试里只关心序列化后的文本长度。 */
const tool: ToolSchema = { name: 'lookup', description: 'look things up', parameters: { type: 'object' } }

/** 一个没有图片的请求：系统文本、带文件块的用户消息与一份工具声明。 */
const plainRequest: ResolvedChatRequest = {
  route: { provider: 'stub', model: 'm' },
  messages: [
    { role: 'system', content: 'abcd' },
    {
      role: 'user',
      content: [{ type: 'text', text: '中文' }, { type: 'file', attachment: fileRef }],
    },
  ],
  tools: [tool],
}

/** 一个带两张图片的请求：图片块加一行 ASCII 文本；张数只用于统计，不参与乘法。 */
const imageRequest: ResolvedChatRequest = {
  route: { provider: 'stub', model: 'm' },
  messages: [{
    role: 'user',
    content: [
      { type: 'text', text: 'abcd' },
      { type: 'image', attachment: imageRef },
      { type: 'image', attachment: { ...imageRef, id: 'img-2', sha256: 'j'.repeat(64) } },
    ],
  }],
}

/** 一份计数完整、`total` 与分项一致的估计。 */
function estimate(total: number, unknownImages = 0): TokenEstimate {
  return { text: total, files: 0, tools: 0, images: 0, total, unknownImages }
}

test('estimateTextTokens：ASCII 按每 4 字符 1 token 向上取整', () => {
  assert.equal(TEXT_CHARS_PER_TOKEN, 4)
  assert.equal(estimateTextTokens(''), 0)
  assert.equal(estimateTextTokens('abcd'), 1)
  assert.equal(estimateTextTokens('abcde'), 2)
  assert.equal(estimateTextTokens('a'.repeat(1_000)), 250)
})

test('estimateTextTokens：非 ASCII 每个字符 1 token，与 ASCII 部分相加', () => {
  assert.equal(estimateTextTokens('中文'), 2)
  assert.equal(estimateTextTokens('ab中文'), 3)
  assert.equal(estimateTextTokens('a😀'), 2)
})

test('estimateContentTokens：字符串整体按文本计', () => {
  assert.deepEqual({ ...estimateContentTokens('abcd') }, {
    tokens: 1,
    images: 0,
    files: 0,
    unknownImages: 0,
  })
})

test('estimateContentTokens：文本块与文件占位文本计入 token，图片只记张数', () => {
  const content = [
    { type: 'text', text: 'abcd' } as const,
    { type: 'file', attachment: fileRef } as const,
    { type: 'image', attachment: imageRef } as const,
  ]
  assert.deepEqual({ ...estimateContentTokens(content) }, {
    tokens: 1 + estimateTextTokens(FILE_PLACEHOLDER),
    images: 1,
    files: 1,
    unknownImages: 1,
  })
})

test('estimateContentTokens：空块数组是零', () => {
  assert.deepEqual({ ...estimateContentTokens([]) }, {
    tokens: 0,
    images: 0,
    files: 0,
    unknownImages: 0,
  })
})

test('estimateToolSchemaTokens：没有工具是 0', () => {
  assert.equal(estimateToolSchemaTokens(undefined), 0)
  assert.equal(estimateToolSchemaTokens([]), 0)
})

test('estimateToolSchemaTokens：按 name/description/parameters 序列化求和', () => {
  const one = estimateTextTokens(JSON.stringify({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  }))
  assert.equal(estimateToolSchemaTokens([tool]), one)
  assert.equal(estimateToolSchemaTokens([tool, tool]), one * 2)
})

test('estimateToolSchemaTokens：只序列化声明的三个字段，其余键不参与', () => {
  const withExtra = {
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    secret: 'x'.repeat(100),
  } as unknown as ToolSchema
  assert.equal(estimateToolSchemaTokens([withExtra]), estimateToolSchemaTokens([tool]))
})

test('estimateMessagesTokens：assistant 的 toolCalls 名称与参数计入 text，请求路径同一口径', () => {
  const call = { callId: 'call-1', name: 'lookup', arguments: '{"q":"abcd"}' }
  const messages = [
    { role: 'assistant', content: '', toolCalls: [call] },
    { role: 'tool', content: 'ok', toolCallId: call.callId },
  ] as const
  const callTokens = estimateTextTokens(call.name) + estimateTextTokens(call.arguments)
  const history = estimateMessagesTokens(messages)
  assert.deepEqual({ ...history }, {
    text: callTokens + 1,
    files: 0,
    tools: 0,
    images: 0,
    total: callTokens + 1,
    unknownImages: 0,
  })
  const request = estimateRequestTokens({ route: { provider: 'stub', model: 'm' }, messages, tools: [tool] })
  assert.equal(request.text, history.text)
  assert.equal(request.total, history.total + estimateToolSchemaTokens([tool]))
})

test('estimateRequestTokens：累加正文、文件占位与工具声明，没有图片时全部已知', () => {
  const tools = estimateToolSchemaTokens([tool])
  const result = estimateRequestTokens(plainRequest)
  assert.deepEqual({ ...result }, {
    text: 1 + 2,
    files: estimateTextTokens(FILE_PLACEHOLDER),
    tools,
    images: 0,
    total: 1 + 2 + estimateTextTokens(FILE_PLACEHOLDER) + tools,
    unknownImages: 0,
  })
})

test('estimateRequestTokens：没有图片口径时图片记 unknown、不进总量', () => {
  const result = estimateRequestTokens(imageRequest)
  assert.deepEqual({ ...result }, {
    text: 1,
    files: 0,
    tools: 0,
    images: 0,
    total: 1,
    unknownImages: 2,
  })
})

test('estimateRequestTokens：imageTokens 是全部图片的估算总量，不乘图片张数', () => {
  const result = estimateRequestTokens(imageRequest, { imageTokens: 85 })
  assert.deepEqual({ ...result }, {
    text: 1,
    files: 0,
    tools: 0,
    images: 85,
    total: 86,
    unknownImages: 0,
  })
})

test('estimateRequestTokens：非法 imageTokens 不采用，图片仍记 unknown', () => {
  for (const imageTokens of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
    const result = estimateRequestTokens(imageRequest, { imageTokens })
    assert.equal(result.images, 0)
    assert.equal(result.total, 1)
    assert.equal(result.unknownImages, 2)
  }
})

test('contextPressure：给出窗口时算比值与余量，并保留完整分项', () => {
  const full = estimate(100)
  const pressure = contextPressure(full, 1_000)
  assert.deepEqual({ ...pressure }, {
    estimate: { total: 100, breakdown: full },
    contextWindow: 1_000,
    ratio: 0.1,
    remaining: 900,
    partial: false,
  })
})

test('contextPressure：超出窗口时余量为负，不裁剪成 0', () => {
  const pressure = contextPressure(estimate(1_200), 1_000)
  assert.equal(pressure.remaining, -200)
  assert.equal(pressure.ratio, 1.2)
})

test('contextPressure：没有可信窗口时省略分母相关的三项', () => {
  for (const contextWindow of [undefined, 0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
    const pressure = contextPressure(estimate(100), contextWindow)
    assert.equal('contextWindow' in pressure, false)
    assert.equal('ratio' in pressure, false)
    assert.equal('remaining' in pressure, false)
  }
})

test('contextPressure：未估算图片时标 partial', () => {
  assert.equal(contextPressure(estimate(100, 2), 1_000).partial, true)
  assert.equal(contextPressure(estimate(100, 0), 1_000).partial, false)
})

test('measureContext：没有事件或没有 header 时返回空 steps', () => {
  assert.deepEqual({ ...measureContext([]) }, { steps: [] })
  const events: RecordEvent[] = [
    { seq: 0, time: 0, type: 'user/message', data: { content: 'hi' } },
    { seq: 1, time: 1, type: 'step/start', data: { index: 1 } },
  ]
  const result = measureContext(events)
  assert.deepEqual({ ...result }, { steps: [] })
  assert.equal('latest' in result, false)
  assert.equal('peak' in result, false)
})

test('measureContext：只有 estimatedInputTokens 时只给总量，不拆分项', () => {
  const result = measureContext([
    header(0, { step: 1, estimatedInputTokens: 100, contextWindow: 1_000 }),
  ])
  assert.equal(result.steps.length, 1)
  assert.equal(result.steps[0]?.step, 1)
  const pressure = result.steps[0]?.pressure
  assert.deepEqual({ ...pressure?.estimate }, { total: 100 })
  assert.equal(pressure?.estimate.breakdown, undefined)
  assert.equal(pressure?.ratio, 0.1)
  assert.equal(pressure?.remaining, 900)
  assert.equal(pressure?.partial, false)
})

test('measureContext：有完整 estimate 时保留分项并按 unknownImages 标 partial', () => {
  const breakdown: TokenEstimate = { text: 200, files: 40, tools: 30, images: 30, total: 300, unknownImages: 2 }
  const result = measureContext([
    header(0, { step: 1, estimate: breakdown, contextWindow: 600 }),
  ])
  const pressure = result.steps[0]?.pressure
  assert.deepEqual({ ...pressure?.estimate }, { total: 300, breakdown })
  assert.equal(pressure?.ratio, 0.5)
  assert.equal(pressure?.remaining, 300)
  assert.equal(pressure?.partial, true)
})

test('measureContext：latest 是最后一步，peak 按总量取最大（并列取靠前）', () => {
  const result = measureContext([
    header(0, { step: 1, estimatedInputTokens: 100 }),
    header(1, { step: 2, estimatedInputTokens: 300 }),
    header(2, { step: 3, estimatedInputTokens: 200 }),
  ])
  assert.deepEqual(result.steps.map((step) => step.step), [1, 2, 3])
  assert.equal(result.latest?.estimate.total, 200)
  assert.equal(result.peak?.estimate.total, 300)
  // 并列取靠前：第一步与第二步同为最大时 peak 仍是第一步。
  const tie = measureContext([
    header(0, { step: 1, estimatedInputTokens: 300 }),
    header(1, { step: 2, estimatedInputTokens: 300 }),
  ])
  assert.equal(tie.peak, tie.steps[0]?.pressure)
})

test('measureContext：负数、字符串、非有限数字与坏 estimate 跳过，不抛', () => {
  const events = [
    header(0, { step: 1, estimatedInputTokens: -5 }),
    header(1, { step: 2, estimatedInputTokens: '120' }),
    header(2, { step: 3, estimatedInputTokens: Number.NaN }),
    header(3, { step: 4, estimatedInputTokens: Number.POSITIVE_INFINITY }),
    header(4, { step: 5, estimate: { text: '0', files: 0, tools: 0, images: 0, unknownImages: 0, total: 10 } }),
    header(5, { step: 6, estimate: { text: 0, files: 0, tools: 0, images: 0, unknownImages: 0 } }),
    header(6, { step: '7', estimatedInputTokens: 10 }),
  ]
  assert.deepEqual({ ...measureContext(events) }, { steps: [] })
})

test('measureContext：坏 estimate 但合法 estimatedInputTokens 时用总量补齐', () => {
  const result = measureContext([
    header(0, {
      step: 1,
      estimatedInputTokens: 120,
      estimate: { text: '0', files: 0, tools: 0, images: 0, unknownImages: 0, total: 10 },
    }),
  ])
  assert.equal(result.steps.length, 1)
  assert.deepEqual({ ...result.steps[0]?.pressure.estimate }, { total: 120 })
})

test('measureContext：坏 contextWindow 只丢分母，估计照旧', () => {
  const result = measureContext([
    header(0, { step: 1, estimatedInputTokens: 100, contextWindow: 'big' }),
  ])
  const pressure = result.steps[0]?.pressure
  assert.equal(pressure?.estimate.total, 100)
  assert.equal('contextWindow' in (pressure ?? {}), false)
})

test('measureContext：后面的 header 被跳过时 latest 保持最后一个可读步', () => {
  const result = measureContext([
    header(0, { step: 1, estimatedInputTokens: 100 }),
    header(1, { step: 2, estimatedInputTokens: 150 }),
    header(2, { step: 3, estimatedInputTokens: -1 }),
  ])
  assert.equal(result.latest?.estimate.total, 150)
  assert.equal(result.steps.length, 2)
})
