/**
 * 摘要契约：指令与请求形状、图片占位、发送窗口与预算、缩跨度、缩小判据。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { LlmMessage, ToolSchema } from '@new-harness/llm'
import {
  SUMMARY_INSTRUCTION,
  SUMMARY_INSTRUCTION_TOKENS,
  buildSummaryRequest,
  checkpointContent,
  checkSummaryShrink,
  collapseImageBlocks,
  findSpanEnd,
  resolveSummaryWindow,
  summarySendBudget,
} from '../src/index.ts'
import type { MessageEntry } from '../src/index.ts'

/** 一张只带引用、不带字节的图片。 */
const IMAGE_REF = {
  id: 'img-1',
  mediaType: 'image/png' as const,
  size: 4,
  sha256: 'a'.repeat(64),
}

/** 一条带图片的 user 消息。 */
const IMAGE_MESSAGE: LlmMessage = {
  role: 'user',
  content: [{ type: 'text', text: '看图' }, { type: 'image', attachment: IMAGE_REF }],
}

/** 一条使用工具 schema 的声明。 */
const TOOLS: readonly ToolSchema[] = [
  { name: 'read', description: 'read a file', parameters: { type: 'object' } },
]

/** 一条消息条目。 */
function entry(seq: number): MessageEntry {
  return { seq, message: { role: 'user', content: `user-${seq}` } }
}

test('C42 摘要请求带固定指令，图片块换成 [image <id>] 占位', () => {
  const request = buildSummaryRequest({ span: [IMAGE_MESSAGE], maxTokens: 512 })
  assert.equal(request.messages.length, 2)
  const last = request.messages.at(-1)!
  assert.equal(last.role, 'user')
  assert.equal(last.content, SUMMARY_INSTRUCTION)
  const first = request.messages[0]!
  assert.ok(Array.isArray(first.content))
  assert.equal(first.content.some((block) => block.type === 'image'), false)
  const texts = first.content.filter((block) => block.type === 'text').map((block) => block.text)
  assert.ok(texts.includes('[image img-1]'))
  assert.equal(request.maxTokens, 512)
  assert.equal(request.tools, undefined)
  // 原消息不被改写，引用仍在。
  assert.ok(Array.isArray(IMAGE_MESSAGE.content))
})

test('摘要指令逐字包含 §5.5 的当前请求保全规则，并保留八节结构', () => {
  const RULE = '- 历史里可能包含当前正在处理的用户请求。若最后一条 user 消息提出的要求还没有完成，'
    + '把它写进「未完成的工作」与「下一步」，并在「目标与约束」里逐字保留它的关键约束。'
  const request = buildSummaryRequest({ span: [IMAGE_MESSAGE], maxTokens: 128 })
  const instruction = request.messages.at(-1)!.content
  assert.equal(typeof instruction, 'string')
  if (typeof instruction !== 'string') return
  assert.ok(instruction.includes(RULE), 'missing frozen current-request rule')
  const headings = [
    '## 目标与约束',
    '## 已确认的决策',
    '## 代码与文件',
    '## 错误与修复',
    '## 仍然有效的工具事实',
    '## 未完成的工作',
    '## 当前位置',
    '## 下一步',
  ]
  for (const heading of headings) assert.ok(instruction.includes(heading), `missing ${heading}`)
})

test('C44 跨度的工具声明随请求带上，并计入发送预算', () => {
  const request = buildSummaryRequest({ span: [IMAGE_MESSAGE], tools: TOOLS, maxTokens: 512 })
  assert.deepEqual(request.tools, TOOLS)
  const base = summarySendBudget(10_000, 512, 0)
  const withTools = summarySendBudget(10_000, 512, 300)
  assert.equal(base - withTools, 300)
  assert.equal(base, 10_000 - 512 - SUMMARY_INSTRUCTION_TOKENS)
})

test('C21 窗口连输出+指令都装不下是配置错误', () => {
  assert.throws(
    () => summarySendBudget(512 + SUMMARY_INSTRUCTION_TOKENS - 1, 512, 0),
    (error: unknown) => {
      assert.ok(error instanceof Error)
      assert.equal((error as { code?: string }).code, 'CONFIG_INVALID')
      return true
    },
  )
})

test('C42 摘要窗口来源：适配器 > summary.contextWindow > 同路由主窗口 > 策略预算', () => {
  assert.equal(resolveSummaryWindow({ preparedWindow: 1, configuredWindow: 2, sameRoute: true, policyContextWindow: 3, historyBudgetTokens: 4 }), 1)
  assert.equal(resolveSummaryWindow({ configuredWindow: 2, sameRoute: true, policyContextWindow: 3, historyBudgetTokens: 4 }), 2)
  assert.equal(resolveSummaryWindow({ sameRoute: true, policyContextWindow: 3, historyBudgetTokens: 4 }), 3)
  assert.equal(resolveSummaryWindow({ sameRoute: false, policyContextWindow: 3, historyBudgetTokens: 4 }), 4)
  assert.equal(resolveSummaryWindow({ sameRoute: false, historyBudgetTokens: 4 }), 4)
  assert.equal(resolveSummaryWindow({ sameRoute: false }), undefined)
})

test('C42 不同路由不得借用主路由窗口', () => {
  const window = resolveSummaryWindow({ sameRoute: false, policyContextWindow: 200_000 })
  assert.equal(window, undefined)
})

test('C13 缩小判据比较检查点消息（框定+摘要）与跨度价', () => {
  const content = checkpointContent('很短')
  const shrunk = checkSummaryShrink({ checkpointContent: content, spanPrice: 1_000 })
  assert.equal(shrunk.smaller, true)
  assert.ok(shrunk.afterPrice < 1_000)
  const equal = checkSummaryShrink({ checkpointContent: content, spanPrice: shrunk.afterPrice })
  assert.equal(equal.smaller, false)
})

test('C27 发送预算不足时缩到更小的安全边界，缩不动则返回 undefined', () => {
  const entries = [entry(0), entry(1), entry(2), entry(3)]
  const prices = [100, 100, 100, 100]
  assert.equal(findSpanEnd({ entries, prices, chosenEnd: 3, budget: 400, lowerBoundSeq: -1 }), 3)
  assert.equal(findSpanEnd({ entries, prices, chosenEnd: 3, budget: 250, lowerBoundSeq: -1 }), 1)
  assert.equal(findSpanEnd({ entries, prices, chosenEnd: 3, budget: 100, lowerBoundSeq: -1 }), 0)
  assert.equal(findSpanEnd({ entries, prices, chosenEnd: 3, budget: 99, lowerBoundSeq: -1 }), undefined)
})

test('C27 前移不得越过吸收下界', () => {
  const entries = [entry(0), entry(1), entry(2), entry(3)]
  const prices = [100, 100, 100, 100]
  assert.equal(findSpanEnd({ entries, prices, chosenEnd: 3, budget: 100, lowerBoundSeq: 2 }), undefined)
  assert.equal(findSpanEnd({ entries, prices, chosenEnd: 3, budget: 300, lowerBoundSeq: 2 }), 2)
})

test('图片占位只改块数组消息，纯文本原样返回', () => {
  const text: LlmMessage = { role: 'assistant', content: 'plain' }
  assert.equal(collapseImageBlocks(text), text)
  const collapsed = collapseImageBlocks(IMAGE_MESSAGE)
  assert.notEqual(collapsed, IMAGE_MESSAGE)
  assert.equal(Array.isArray(collapsed.content), true)
})

test('检查点框定使用固定文本与 <checkpoint> 块', () => {
  const content = checkpointContent('  摘要正文  ')
  assert.ok(content.startsWith('[上下文检查点]'))
  assert.ok(content.endsWith('<checkpoint>\n摘要正文\n</checkpoint>'))
})
