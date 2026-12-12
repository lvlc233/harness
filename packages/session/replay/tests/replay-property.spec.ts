/**
 * replay 性质测试：30 条确定性随机会话，覆盖文本/工具/图片/文件/压缩/失败步/多轮。
 *
 * 每条会话断言：
 * 1) `replayRequests(events, { images })` 与脚本 provider 实收请求逐字段相等；
 * 2) 日志里不出现 base64（只有引用）；
 * 3) 请求构造失败的步进 `notSent`，`verifySession()` 仍 `ok`（失败步不污染整份会话）；
 * 4) 没有失败步的会话 `notSent` 为空。
 *
 * 随机数用固定种子（mulberry32），失败时可只凭 seed 复现，不依赖时间/网络。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import AgentRegistry from '@new-harness/agent'
import RecordStore from '@new-harness/record'
import type { Record as RecordLog, RecordId } from '@new-harness/record'
import LlmRegistry from '@new-harness/llm'
import type { ChatRequest, StreamEvent } from '@new-harness/llm'
import ContextRegistry from '@new-harness/context'
import ToolRegistry from '@new-harness/tools'
import { AgentLoop, replayRequests } from '@new-harness/loop'
import type { LoopBinding } from '@new-harness/loop'
import { REACT_MODE } from '@new-harness/mode'
import { AttachmentService, fileExtension } from '@new-harness/attachment'
import type { FileAttachmentRef, ImageAttachmentRef, StoredImage } from '@new-harness/attachment'
import SessionPersistence, { readSessionEvents } from '@new-harness/session-persistence-jsonl'
import { verifySession } from '../src/index.ts'

/** 测试里唯一的 provider 身份。 */
const ROUTE = { provider: 'stub', model: 'stub-1' } as const

/** 固定种子随机数；返回 [0,1)。 */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let value = Math.imul(state ^ (state >>> 15), 1 | state)
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

/** 内存附件 provider：按引用返回固定字节。 */
class MemoryAttachments extends AttachmentService {
  /** 引用 id → 已存字节。 */
  readonly items = new Map<string, StoredImage>()

  constructor(ctx: Context) {
    super(ctx)
  }

  /** 内存 provider 不落盘；目录只用来让引用里的路径有来源。 */
  readonly fileDirectory = '/home/attachments'

  /**
   * @param ref - 除 `path` 之外的文件身份。
   * @returns 与 `storeFile()` 同源的绝对路径。
   */
  fileLocation(ref: Omit<FileAttachmentRef, 'path'>): string {
    return `${this.fileDirectory}/${ref.sha256}${fileExtension(ref.mediaType)}`
  }

  protected async store(_ref: ImageAttachmentRef, _data: Uint8Array): Promise<void> {}

  async read(ref: ImageAttachmentRef): Promise<StoredImage> {
    const image = this.items.get(ref.id)
    if (image === undefined) throw new Error(`missing test image ${ref.id}`)
    return image
  }

  async has(_ref: ImageAttachmentRef): Promise<boolean> {
    return true
  }

  protected async storeFile(_ref: FileAttachmentRef, _data: Uint8Array): Promise<void> {}

  async readFile(_ref: FileAttachmentRef): Promise<{ mediaType: string; data: string }> {
    return { mediaType: 'text/plain', data: '' }
  }
}

/** boot 后的观察面。 */
interface Booted {
  readonly ctx: Context
  readonly home: string
  readonly sessionId: string
  readonly recordId: RecordId
  readonly persistence: SessionPersistence
  readonly attachments: MemoryAttachments
}

/** 启动一个真实 loop + JSONL 持久化 + 内存附件的最小 harness。 */
async function boot(): Promise<Booted> {
  const home = await mkdtemp(join(tmpdir(), 'harness-replay-property-'))
  const ctx = new Context()
  await ctx.use(AgentRegistry)
  await ctx.use(RecordStore)
  await ctx.use(LlmRegistry)
  await ctx.use(ContextRegistry)
  await ctx.use(ToolRegistry)
  await ctx.use(AgentLoop)
  const persistence = new SessionPersistence(ctx, { home })
  const opened = await persistence.open()
  const attachments = new MemoryAttachments(ctx)
  return { ctx, home, sessionId: opened.sessionId, recordId: opened.record.id, persistence, attachments }
}

/** 脚本化 provider：每次调用取走下一段脚本。 */
interface Scripted {
  readonly requests: ChatRequest[]
}

/**
 * 注册一个按队列吐事件的 provider。
 * @param ctx - context。
 * @param scripts - 每次调用的脚本；用尽后回一段文本。
 * @returns 请求观察面。
 */
function installLlm(ctx: Context, scripts: StreamEvent[][]): Scripted {
  const requests: ChatRequest[] = []
  const queue = [...scripts]
  ctx.llm.register(ROUTE.provider, () => ({
    async *stream(request: ChatRequest): AsyncGenerator<StreamEvent> {
      requests.push(request)
      for (const event of queue.shift() ?? [{ type: 'text-delta', text: 'fallback' }, { type: 'done', finishReason: 'stop' }]) {
        yield event
      }
    },
  }))
  return { requests }
}

/** 一轮会话的生成形态。 */
type Turn =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'tool'; readonly calls: number }
  | { readonly kind: 'mixed'; readonly images: number; readonly file: boolean }
  | { readonly kind: 'failBuild' }

/** 一条随机会话。 */
interface Scenario {
  readonly seed: number
  readonly turns: readonly Turn[]
  readonly compact: boolean
}

/** 按 seed 生成会话；保证 30 条里图片/文件/失败步/压缩都出现。 */
function scenarioOf(seed: number): Scenario {
  const rand = mulberry32(seed)
  const count = 1 + Math.floor(rand() * 4)
  const turns: Turn[] = []
  for (let index = 0; index < count; index += 1) {
    const kind = (seed + index) % 5
    if (kind === 0) turns.push({ kind: 'text', text: `文本 ${seed}-${index}` })
    else if (kind === 1) turns.push({ kind: 'tool', calls: 1 + Math.floor(rand() * 2) })
    else if (kind === 2) turns.push({ kind: 'mixed', images: 1 + Math.floor(rand() * 2), file: false })
    else if (kind === 3) turns.push({ kind: 'mixed', images: 0, file: true })
    else turns.push({ kind: 'text', text: `长文本 ${seed}-${index} `.repeat(4) })
  }
  if (seed % 2 === 0) turns.push({ kind: 'failBuild' })
  // 压缩形态要够两轮：替换事件写在第一轮结束之后，第二轮请求才会折叠到它。
  if (seed % 3 === 0 && turns.length < 2) turns.push({ kind: 'text', text: `after compact ${seed}` })
  return { seed, turns, compact: seed % 3 === 0 }
}

/**
 * 把已有可见历史写成一条检查点替换事件。
 *
 * 真实会话里压缩包写的就是这种事件（`replace` 覆盖从 seq 0 到上一条已闭合轮的
 * 末尾）；这里直接写进 record，用来验证请求组装与 `replayRequests()` 折叠到同
 * 一个替换视图。
 * @param record - 目标 record。
 * @param route - 摘要路由，只写进事件身份。
 */
async function appendCheckpoint(
  record: RecordLog,
  route: { readonly provider: string; readonly model: string },
): Promise<void> {
  const events = record.events()
  const endSeq = events.at(-1)!.seq
  await record.append('compaction/checkpoint', {
    replace: { startSeq: 0, endSeq, message: { role: 'user', content: '[上下文检查点] 早前历史已压缩' } },
    trigger: 'pressure',
    turn: 1,
    step: 1,
    provider: route.provider,
    model: route.model,
    historyBeforeTokens: 0,
    historyAfterTokens: 0,
  })
}

/** 一条会话用到的图片引用。 */
interface Fixtures {
  readonly images: ImageAttachmentRef[]
  readonly files: FileAttachmentRef[]
}

/** 生成唯一的图片/文件引用。 */
function fixturesFor(seed: number): Fixtures {
  const images: ImageAttachmentRef[] = []
  const files: FileAttachmentRef[] = []
  for (let index = 0; index < 3; index += 1) {
    const hex = ((seed * 16 + index + 1) % 0xffff).toString(16).padStart(64, '0')
    images.push({ id: hex, mediaType: 'image/png', size: 4 + index, sha256: hex, name: `s${seed}-${index}.png`, width: 512, height: 512 })
    const fileHex = ((seed * 16 + index + 9) % 0xffff).toString(16).padStart(64, '0')
    files.push({
      id: fileHex,
      mediaType: 'text/plain',
      size: 5,
      sha256: fileHex,
      name: `s${seed}-${index}.txt`,
      path: `/home/attachments/${fileHex}.txt`,
    })
  }
  return { images, files }
}

/** 把一轮变成 `send()` 的输入与 provider 脚本。 */
function turnOf(
  turn: Turn,
  seed: number,
  index: number,
  fixtures: Fixtures,
): { input: { content: string; blocks?: readonly unknown[] }; scripts: StreamEvent[][]; sawImage: boolean; sawFile: boolean } {
  if (turn.kind === 'failBuild') {
    return { input: { content: `失败轮 ${seed}` }, scripts: [], sawImage: false, sawFile: false }
  }
  if (turn.kind === 'text') {
    return {
      input: { content: turn.text },
      scripts: [[{ type: 'text-delta', text: `回复 ${seed}-${index}` }, { type: 'done', finishReason: 'stop' }]],
      sawImage: false,
      sawFile: false,
    }
  }
  if (turn.kind === 'tool') {
    const calls: StreamEvent[] = Array.from({ length: turn.calls }, (_, call) => ({
      type: 'tool-call',
      callId: `c-${seed}-${index}-${call}`,
      name: 'read',
      arguments: '{}',
    }))
    return {
      input: { content: `工具轮 ${seed}-${index}` },
      scripts: [
        [...calls, { type: 'done', finishReason: 'tool-calls' }],
        [{ type: 'text-delta', text: `工具完成 ${seed}-${index}` }, { type: 'done', finishReason: 'stop' }],
      ],
      sawImage: false,
      sawFile: false,
    }
  }
  const blocks: unknown[] = [{ type: 'text', text: `混合轮 ${seed}-${index}` }]
  for (let image = 0; image < turn.images; image += 1) {
    const ref = fixtures.images[(index + image) % fixtures.images.length]!
    blocks.push({ type: 'image', attachment: ref })
  }
  if (turn.file) blocks.push({ type: 'file', attachment: fixtures.files[index % fixtures.files.length]! })
  return {
    input: { content: `混合轮 ${seed}-${index}`, blocks },
    scripts: [[{ type: 'text-delta', text: `混合完成 ${seed}-${index}` }, { type: 'done', finishReason: 'stop' }]],
    sawImage: turn.images > 0,
    sawFile: turn.file,
  }
}

test('replay 性质：30 条随机会话的请求可深等重建，失败步只进 notSent', async () => {
  let sawImage = false
  let sawFile = false
  let sawFail = false
  let sawCompact = false

  for (let seed = 1; seed <= 30; seed += 1) {
    const scenario = scenarioOf(seed)
    const fixtures = fixturesFor(seed)
    const app = await boot()
    try {
      // 所有引用都先放好字节：回放侧会按 fixtures 全量建 images 映射。
      for (const ref of fixtures.images) {
        app.attachments.items.set(ref.id, { mediaType: 'image/png', data: Buffer.alloc(ref.size, 0x41).toString('base64') })
      }
      app.ctx.tools.declare({
        name: 'read',
        description: 'read a file',
        parameters: { type: 'object' },
        execute() {
          return { content: 'ok' }
        },
      })
      const turns = scenario.turns.map((turn, index) => turnOf(turn, seed, index, fixtures))
      const scripts = turns.flatMap((turn) => turn.scripts)
      const llm = installLlm(app.ctx, scripts)
      const binding: LoopBinding = {
        record: app.recordId,
        route: { provider: ROUTE.provider, model: ROUTE.model },
        mode: REACT_MODE,
      }
      const handle = await app.ctx.agents.create({ driver: binding })
      try {
        for (const [index, turn] of scenario.turns.entries()) {
          const input = turns[index]!.input as { content: string; blocks?: readonly unknown[] }
          if (turn.kind === 'failBuild') {
            sawFail = true
            // 同名工具 schema 让 buildRequest 在写 header 之前抛错。
            app.ctx.context.registerToolSchemas({
              name: `dup-${seed}`,
              schemas: () => [{ name: 'read', description: 'dup', parameters: { type: 'object' } }],
            })
            handle.send({ content: input.content })
            await assert.rejects(handle.whenIdle(), /duplicate tool schema/, `seed ${seed}`)
            continue
          }
          // 压缩形态：第一卷结束后写一条替换事件，把已有可见历史压成一条检查点。
          // 真实压缩包写的就是这种事件；之后的请求与回放都必须折叠到同一个视图。
          if (scenario.compact && index === 1) {
            const record = app.ctx.records.get(app.recordId)
            assert.ok(record !== undefined)
            await appendCheckpoint(record, ROUTE)
            sawCompact = true
          }
          sawImage ||= turns[index]!.sawImage
          sawFile ||= turns[index]!.sawFile
          handle.send({ content: input.content, ...(input.blocks === undefined ? {} : { blocks: input.blocks as never }) })
          await handle.whenIdle()
        }
      } finally {
        await handle.dispose()
      }
      await app.persistence.flush()

      const events = await readSessionEvents(app.home, app.sessionId)
      const images = new Map<string, StoredImage>()
      for (const ref of fixtures.images) images.set(ref.id, await app.attachments.read(ref))
      const replayed = replayRequests(events, { images })
      assert.equal(replayed.length, llm.requests.length, `seed ${seed}: replay count`)
      for (let index = 0; index < replayed.length; index += 1) {
        assert.deepEqual(replayed[index]!.request, llm.requests[index], `seed ${seed}: request ${index}`)
      }
      assert.equal(JSON.stringify(events).includes('"data":"'), false, `seed ${seed}: base64 leaked into log`)

      const report = await verifySession(app.home, app.sessionId)
      assert.equal(report.ok, true, `seed ${seed}: ${report.checks.map((check) => `${check.id}:${check.detail}`).join(' | ')}`)
      const hasFail = scenario.turns.some((turn) => turn.kind === 'failBuild')
      if (hasFail) assert.equal(report.notSent.length, 1, `seed ${seed}: notSent`)
      else assert.equal(report.notSent.length, 0, `seed ${seed}: unexpected notSent`)
    } finally {
      await app.ctx.fiber.dispose()
      await rm(app.home, { recursive: true, force: true })
    }
  }

  // 覆盖性：30 条里四类形态都必须出现，否则这条测试会静默退化成纯文本测试。
  assert.equal(sawImage, true, 'random scenarios never carried an image')
  assert.equal(sawFile, true, 'random scenarios never carried a file')
  assert.equal(sawFail, true, 'random scenarios never carried a failed step')
  assert.equal(sawCompact, true, 'random scenarios never exercised compaction')
})
