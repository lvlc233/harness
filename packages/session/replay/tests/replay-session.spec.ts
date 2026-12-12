/**
 * 端到端回放契约：真实 loop 跑出一份 JSONL 会话（turn1 用户图片成功、turn2
 * 请求构造阶段失败），再用 `verifySession` 校验 ok，并用同一份日志把 turn1
 * 的请求深等重建。
 *
 * 会话走 `@new-harness/session-persistence-jsonl` 真实落盘；附件用内存 provider，
 * 回放侧拿到的是同一份字节，因此不依赖真实附件目录。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import AgentRegistry from '@new-harness/agent'
import RecordStore from '@new-harness/record'
import type { RecordId } from '@new-harness/record'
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

/** 测试里唯一的 provider 身份；模型名由 provider 自己忽略。 */
const ROUTE = { provider: 'stub', model: 'stub-1' } as const

/** 按引用返回固定字节的内存附件 provider；只服务图片读取。 */
class MemoryAttachments extends AttachmentService {
  /** 测试里预先放好的图片字节，按引用 id 索引。 */
  readonly items = new Map<string, StoredImage>()

  /**
   * @param ctx - 拥有该 service 的 context。
   */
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

  /**
   * @param _ref - 已校验的引用。
   * @param _data - 解码后的字节。
   */
  protected async store(_ref: ImageAttachmentRef, _data: Uint8Array): Promise<void> {}

  /**
   * @param ref - 要读取的引用。
   * @returns 预先放好的字节。
   */
  async read(ref: ImageAttachmentRef): Promise<StoredImage> {
    const image = this.items.get(ref.id)
    if (image === undefined) throw new Error(`missing test image ${ref.id}`)
    return image
  }

  /**
   * @param _ref - 要检查的引用。
   * @returns 恒为 true。
   */
  async has(_ref: ImageAttachmentRef): Promise<boolean> {
    return true
  }

  /**
   * @param _ref - 已校验的文件引用。
   * @param _data - 解码后的字节。
   */
  protected async storeFile(_ref: FileAttachmentRef, _data: Uint8Array): Promise<void> {}

  /**
   * @param _ref - 要读取的文件引用。
   * @returns 空文本；本用例不用文件块。
   */
  async readFile(_ref: FileAttachmentRef): Promise<{ mediaType: string; data: string }> {
    return { mediaType: 'text/plain', data: '' }
  }
}

/** boot 之后的观察面。 */
interface Booted {
  /** 挂好 agent/record/llm/context/tools/loop 与持久化的 context。 */
  readonly ctx: Context
  /** 临时 harness home；会话文件在它下面的 sessions/。 */
  readonly home: string
  /** 持久化打开出来的会话 id。 */
  readonly sessionId: string
  /** 该会话绑定的 record id。 */
  readonly recordId: RecordId
  /** JSONL 持久化服务，用来 flush。 */
  readonly persistence: SessionPersistence
  /** 脚本 provider 收到的请求，按调用顺序。 */
  readonly requests: ChatRequest[]
  /** 内存附件 provider。 */
  readonly attachments: MemoryAttachments
}

/**
 * 启动一个最小 harness：真实 loop + JSONL 持久化 + 内存附件。
 * @returns 观察面。
 */
async function boot(): Promise<Booted> {
  const home = await mkdtemp(join(tmpdir(), 'harness-replay-e2e-'))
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
  const requests: ChatRequest[] = []
  ctx.llm.register(ROUTE.provider, () => ({
    async *stream(request: ChatRequest): AsyncGenerator<StreamEvent> {
      requests.push(request)
      yield { type: 'text-delta', text: '第一轮完成' }
      yield { type: 'done', finishReason: 'stop' }
    },
  }))
  return {
    ctx,
    home,
    sessionId: opened.sessionId,
    recordId: opened.record.id,
    persistence,
    requests,
    attachments,
  }
}

test('真实 JSONL：图片步深等重建，失败步进 notSent，verifySession ok', async (t) => {
  const app = await boot()
  t.after(async () => {
    await app.ctx.fiber.dispose()
    await rm(app.home, { recursive: true, force: true })
  })

  app.ctx.tools.declare({
    name: 'read',
    description: 'read a file',
    parameters: { type: 'object' },
    execute() {
      return { content: 'ok' }
    },
  })

  const image: ImageAttachmentRef = {
    id: 'a'.repeat(64),
    mediaType: 'image/png',
    size: 4,
    sha256: 'a'.repeat(64),
    name: 'shot.png',
    width: 512,
    height: 512,
  }
  app.attachments.items.set(image.id, {
    mediaType: 'image/png',
    data: Buffer.alloc(4, 0x41).toString('base64'),
  })

  const binding: LoopBinding = {
    record: app.recordId,
    route: { provider: ROUTE.provider, model: ROUTE.model },
    mode: REACT_MODE,
  }
  const handle = await app.ctx.agents.create({ driver: binding })

  handle.send({ content: '看图', blocks: [{ type: 'image', attachment: image }] })
  await handle.whenIdle()

  // 第二轮：组装时同名工具 schema，buildRequest 抛错。
  app.ctx.context.registerToolSchemas({
    name: 'dup',
    schemas: () => [{ name: 'read', description: 'dup', parameters: { type: 'object' } }],
  })
  handle.send({ content: '第二轮' })
  await assert.rejects(handle.whenIdle(), /duplicate tool schema "read"/)
  await handle.dispose()
  await app.persistence.flush()

  const events = await readSessionEvents(app.home, app.sessionId)
  const images = new Map<string, StoredImage>([[image.id, await app.attachments.read(image)]])
  const replayed = replayRequests(events, { images })
  assert.equal(replayed.length, 1)
  // 重建出的请求与脚本 provider 真收到的请求逐字段相等。
  assert.deepEqual(replayed[0]?.request, app.requests[0])

  const report = await verifySession(app.home, app.sessionId)
  assert.equal(report.ok, true)
  assert.equal(report.requests.length, 1)
  assert.deepEqual(report.notSent, [{
    turn: 2,
    step: 1,
    outcome: 'failed',
    error: 'duplicate tool schema "read" from sources "input.tools" and "dup"',
  }])
})
