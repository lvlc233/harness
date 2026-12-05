/**
 * agent 间消息的契约测试（真实服务与关系，假 driver 不跑模型）：
 *
 * - 父↔子、同父兄弟投递；pre-step 注入不唤醒、不触发模型；
 * - 跨树/未知 agent/自己都明确报错，不静默丢弃；
 * - 广播只到同父兄弟、每份消息独立且共享 broadcastId；
 * - inbox 按 offset 幂等读取，单页上限；
 * - 消息文本上限；
 * - `agent/message` 审计事件写进 session record，且不进入模型历史；
 * - 重开进程后持久 inbox 仍可按 offset 读；
 * - 损坏的 inbox 行带行号报错，不被跳过或静默合并；
 * - 三个工具从执行上下文解析 from，拒绝伪造。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brandString } from '@new-harness/brand'
import { Context } from 'cordis'
import AgentRegistry from '@new-harness/agent'
import type { Agent, AgentDriver, AgentDriverHost, AgentHandle, AgentId } from '@new-harness/agent'
import AgentRelationRegistry from '@new-harness/agent-relation'
import RecordStore from '@new-harness/record'
import type { RecordEvent, RecordId } from '@new-harness/record'
import SessionPersistence, { readSessionEvents } from '@new-harness/session-persistence-jsonl'
import ToolRegistry from '@new-harness/tools'
import { AgentMessageService, mountAgentMessages } from '../src/index.ts'

/** 只记录 host、不推进任何模型的假 driver。 */
class FakeDriver implements AgentDriver {
  /** 由 runtime 在 start 时给出。 */
  host: AgentDriverHost | undefined

  /** 被调用 take() 的次数；正常应为 0（消息不唤醒模型）。 */
  takeCalls = 0

  /**
   * @param _agent - 只读 agent 视图，本驱动不需要。
   * @param host - 运行时通道。
   */
  start(_agent: Agent, host: AgentDriverHost): void {
    this.host = host
  }

  /**
   * 取走并返回当前所有注入文本（与 loop 的 pre-step 行为一致：取走后清空）。
   * @returns 注入正文。
   */
  takeInjected(): readonly string[] {
    return (this.host?.takeInjected() ?? []).map((entry) => entry.content)
  }
}

/** 一个已挂载的消息测试夹具。 */
interface Fixture {
  /** 测试 context。 */
  readonly ctx: Context
  /** 消息服务。 */
  readonly service: AgentMessageService
  /** home。 */
  readonly home: string
  /** 根 agent。 */
  readonly root: AgentHandle
  /** root 的子 agent A。 */
  readonly a: AgentHandle
  /** root 的子 agent B。 */
  readonly b: AgentHandle
  /** 另一棵树的父。 */
  readonly q: AgentHandle
  /** 另一棵树的子。 */
  readonly c: AgentHandle
  /** 每个 agent 的假 driver。 */
  readonly drivers: ReadonlyMap<string, FakeDriver>
  /** 执行一个工具，可指定调用方 agent。 */
  readonly run: (name: string, input: unknown, agent?: Agent) => Promise<{ content: string; isError: boolean }>
  /** 卸载工具并释放 context（保留 home 与文件）。 */
  readonly dispose: () => Promise<void>
  /** 卸载并删除临时目录。 */
  readonly cleanup: () => Promise<void>
}

/**
 * 起一个消息测试夹具。
 * @param options - 是否挂 record/persistence 与长度上限。
 * @returns 夹具。
 */
async function boot(options: {
  records?: boolean
  maxTextChars?: number
  inboxLimit?: number
  maxInboxLimit?: number
} = {}): Promise<Fixture> {
  const home = await mkdtemp(join(tmpdir(), 'agent-messages-home-'))
  const ctx = new Context()
  new AgentRegistry(ctx)
  new AgentRelationRegistry(ctx)
  await ctx.use(ToolRegistry)
  if (options.records === true) {
    new RecordStore(ctx)
    new SessionPersistence(ctx, { home })
    await ctx.sessionPersistence.open('session-root')
  }
  const disposeTools = mountAgentMessages(ctx, {
    home,
    ...(options.maxTextChars === undefined ? {} : { maxTextChars: options.maxTextChars }),
    ...(options.inboxLimit === undefined ? {} : { inboxLimit: options.inboxLimit }),
    ...(options.maxInboxLimit === undefined ? {} : { maxInboxLimit: options.maxInboxLimit }),
  })
  const drivers = new Map<string, FakeDriver>()
  ctx.agents.registerDriver((agentOptions) => {
    const driver = new FakeDriver()
    if (agentOptions.id !== undefined) drivers.set(String(agentOptions.id), driver)
    return driver
  })
  const create = async (id: string): Promise<AgentHandle> => {
    const handle = await ctx.agents.create({ id: brandString<AgentId>(id) })
    return handle
  }
  const root = await create('p')
  const a = await create('a')
  const b = await create('b')
  const q = await create('q')
  const c = await create('c')
  if (options.records === true) {
    ;(root.agent as Agent & { sessionId?: string }).sessionId = 'session-root'
  }
  const relations = ctx.agentRelations
  relations.link(root.agent.id, a.agent.id)
  relations.link(root.agent.id, b.agent.id)
  relations.link(q.agent.id, c.agent.id)
  const run = async (
    name: string,
    input: unknown,
    agent?: Agent,
  ): Promise<{ content: string; isError: boolean }> => {
    const execution = await ctx.tools.execute(
      [{ callId: 'c1', name, arguments: JSON.stringify(input) }],
      agent === undefined ? {} : { agent },
    )
    const result = execution.results[0]!
    return { content: result.content, isError: result.isError === true }
  }
  return {
    ctx,
    service: ctx.agentMessages,
    home,
    root,
    a,
    b,
    q,
    c,
    drivers,
    run,
    dispose: async () => {
      disposeTools()
      await ctx.fiber.dispose()
    },
    cleanup: async () => {
      disposeTools()
      await ctx.fiber.dispose()
      await rm(home, { recursive: true, force: true })
    },
  }
}

test('1) 父→子：投递、pre-step 注入、record 审计，且不唤醒模型', async () => {
  const fixture = await boot({ records: true })
  try {
    const inboxEvents: string[] = []
    fixture.ctx.on('agent/inbox', (_agent, entry) => inboxEvents.push(entry.content))
    const result = await fixture.service.send(fixture.root.agent.id, fixture.a.agent.id, 'hello child')
    assert.equal(result.message.kind, 'direct')
    assert.equal(String(result.message.from), 'p')
    assert.equal(String(result.message.to), 'a')
    assert.equal(result.message.delivered, true)
    assert.equal(result.recorded, true)

    // 注入已在收件方队列里，只在下一步被取走一次；模型没有被唤醒。
    const driver = fixture.drivers.get('a')!
    const injected = driver.takeInjected()
    assert.equal(injected.length, 1)
    assert.match(injected[0] ?? '', /\[agent message\] from=p to=a kind=direct id=msg-/)
    assert.match(injected[0] ?? '', /hello child$/)
    assert.deepEqual(driver.takeInjected(), [])
    assert.equal(driver.takeCalls, 0)
    assert.equal(fixture.a.agent.phase, 'idle')
    assert.deepEqual(inboxEvents, [])

    // inbox 也能读到同一条（注入不消费 inbox）。
    const page = await fixture.service.inbox(fixture.a.agent.id)
    assert.equal(page.total, 1)
    assert.equal(page.messages[0]?.text, 'hello child')

    // 审计事件进 root 的 session record，但不投影成模型历史。
    const record = fixture.ctx.records.get(brandString<RecordId>('session-root'))!
    const events = record.events().filter((event) => event.type === 'agent/message')
    assert.equal(events.length, 1)
    assert.deepEqual(events[0]?.data, {
      id: result.message.id,
      from: 'p',
      to: 'a',
      kind: 'direct',
      text: 'hello child',
      createdAt: result.message.createdAt,
    })
    assert.deepEqual(record.deriveMessages(), [])
  } finally {
    await fixture.cleanup()
  }
})

test('2) 子→父与同父兄弟都允许；没有 session 的 agent 仍投递但 recorded=false', async () => {
  const fixture = await boot({ records: true })
  try {
    const toParent = await fixture.service.send(fixture.a.agent.id, fixture.root.agent.id, 'up')
    assert.equal(toParent.message.delivered, true)
    // a 自己没有 session：镜像落在最近的带 session 的祖先 p 的 record 上。
    assert.equal(toParent.recorded, true)

    const toSibling = await fixture.service.send(fixture.a.agent.id, fixture.b.agent.id, 'sideways')
    assert.equal(toSibling.message.delivered, true)
    assert.equal(toSibling.recorded, true)
    const page = await fixture.service.inbox(fixture.b.agent.id)
    assert.deepEqual(page.messages.map((message) => message.text), ['sideways'])
    assert.match(fixture.drivers.get('p')!.takeInjected()[0] ?? '', /up$/)
  } finally {
    await fixture.cleanup()
  }

  // 没有 records 服务时：消息照常投递、持久化到 inbox，但如实报告 recorded=false。
  const noRecords = await boot()
  try {
    const result = await noRecords.service.send(noRecords.root.agent.id, noRecords.a.agent.id, 'no audit')
    assert.equal(result.message.delivered, true)
    assert.equal(result.recorded, false)
    assert.equal((await noRecords.service.inbox(noRecords.a.agent.id)).total, 1)
  } finally {
    await noRecords.cleanup()
  }
})

test('3) 跨树、未知 agent 与自己：拒绝并说明原因，不产生消息', async () => {
  const fixture = await boot()
  try {
    await assert.rejects(
      () => fixture.service.send(fixture.a.agent.id, fixture.c.agent.id, 'cross'),
      /different trees/,
    )
    await assert.rejects(
      () => fixture.service.send(fixture.a.agent.id, brandString<AgentId>('ghost'), 'ghost'),
      /unknown agent "ghost"/,
    )
    await assert.rejects(
      () => fixture.service.send(fixture.a.agent.id, fixture.a.agent.id, 'self'),
      /cannot message itself/,
    )
    assert.equal((await fixture.service.inbox(fixture.c.agent.id)).total, 0)
    assert.equal((await fixture.service.inbox(fixture.a.agent.id)).total, 0)
    assert.deepEqual(fixture.drivers.get('c')!.takeInjected(), [])
  } finally {
    await fixture.cleanup()
  }
})

test('4) 广播只到同父兄弟：不含自己、父与另一棵树', async () => {
  const fixture = await boot()
  try {
    const result = await fixture.service.broadcast(fixture.a.agent.id, 'all siblings')
    assert.equal(result.recipients.length, 1)
    assert.equal(String(result.recipients[0]?.message.to), 'b')
    assert.equal(result.recipients[0]?.message.kind, 'broadcast')
    assert.equal(result.recipients[0]?.message.broadcastId, result.id)
    assert.equal(result.recipients[0]?.message.delivered, true)

    assert.equal((await fixture.service.inbox(fixture.b.agent.id)).total, 1)
    assert.equal((await fixture.service.inbox(fixture.a.agent.id)).total, 0)
    assert.equal((await fixture.service.inbox(fixture.root.agent.id)).total, 0)
    assert.equal((await fixture.service.inbox(fixture.c.agent.id)).total, 0)
    assert.match(fixture.drivers.get('b')!.takeInjected()[0] ?? '', /kind=broadcast/)
    assert.deepEqual(fixture.drivers.get('p')!.takeInjected(), [])
  } finally {
    await fixture.cleanup()
  }
})

test('5) 没有父或没有存活兄弟时广播明确报错', async () => {
  const fixture = await boot()
  try {
    await assert.rejects(
      () => fixture.service.broadcast(fixture.root.agent.id, 'root'),
      /has no parent/,
    )
    // q 只有 c 一个子；c 的兄弟集合为空。
    await assert.rejects(
      () => fixture.service.broadcast(fixture.c.agent.id, 'only child'),
      /no live siblings/,
    )
  } finally {
    await fixture.cleanup()
  }
})

test('6) inbox offset 幂等：同一 offset 重复读结果相同，nextOffset 推进', async () => {
  const fixture = await boot({ inboxLimit: 1, maxInboxLimit: 2 })
  try {
    await fixture.service.send(fixture.a.agent.id, fixture.b.agent.id, 'one')
    await fixture.service.send(fixture.a.agent.id, fixture.b.agent.id, 'two')
    await fixture.service.send(fixture.a.agent.id, fixture.b.agent.id, 'three')

    const first = await fixture.service.inbox(fixture.b.agent.id)
    assert.equal(first.total, 3)
    assert.equal(first.offset, 0)
    assert.equal(first.nextOffset, 1)
    assert.deepEqual(first.messages.map((message) => message.text), ['one'])
    const again = await fixture.service.inbox(fixture.b.agent.id)
    assert.deepEqual(again, first)

    const second = await fixture.service.inbox(fixture.b.agent.id, { offset: 1 })
    assert.deepEqual(second.messages.map((message) => message.text), ['two'])
    assert.equal(second.nextOffset, 2)

    const beyond = await fixture.service.inbox(fixture.b.agent.id, { offset: 9 })
    assert.equal(beyond.nextOffset, 3)
    assert.deepEqual(beyond.messages, [])

    // 单页条数受 maxInboxLimit 截断，而不是静默全给。
    const capped = await fixture.service.inbox(fixture.b.agent.id, { limit: 99 })
    assert.equal(capped.messages.length, 2)
    assert.equal(capped.nextOffset, 2)
  } finally {
    await fixture.cleanup()
  }
})

test('7) 文本上限与空文本：发送前拒绝，inbox 不变', async () => {
  const fixture = await boot({ maxTextChars: 8 })
  try {
    await assert.rejects(
      () => fixture.service.send(fixture.a.agent.id, fixture.b.agent.id, '123456789'),
      /9 characters, over the 8-character limit/,
    )
    await assert.rejects(
      () => fixture.service.send(fixture.a.agent.id, fixture.b.agent.id, '   '),
      /non-empty string/,
    )
    assert.equal((await fixture.service.inbox(fixture.b.agent.id)).total, 0)
  } finally {
    await fixture.cleanup()
  }
})

test('8) 持久化：record 文件有 agent/message，重开进程后 inbox 按 offset 仍可读', async () => {
  const fixture = await boot({ records: true })
  const first = await fixture.service.send(fixture.root.agent.id, fixture.a.agent.id, 'before restart')
  const second = await fixture.service.send(fixture.root.agent.id, fixture.a.agent.id, 'second')
  // 只释放 context（flush record），先保留 home 用于重开。
  await fixture.dispose()
  const home = fixture.home
  try {
    // record 写进了 JSONL 会话文件，且包含两条审计事件。
    const events = await readSessionEvents(home, 'session-root')
    const audit = events.filter(
      (event): event is RecordEvent<'agent/message'> => event.type === 'agent/message',
    )
    assert.deepEqual(audit.map((event) => event.data.id), [first.message.id, second.message.id])

    // 新进程/新 context 只凭 home 挂服务，就能按 offset 读回持久 inbox。
    const ctx = new Context()
    new AgentRegistry(ctx)
    new AgentRelationRegistry(ctx)
    await ctx.use(ToolRegistry)
    mountAgentMessages(ctx, { home })
    try {
      const page = await ctx.agentMessages.inbox(brandString<AgentId>('a'))
      assert.deepEqual(page.messages.map((message) => message.text), ['before restart', 'second'])
      const secondPage = await ctx.agentMessages.inbox(brandString<AgentId>('a'), { offset: 1 })
      assert.deepEqual(secondPage.messages.map((message) => message.text), ['second'])
      assert.equal(secondPage.nextOffset, 2)
    } finally {
      await ctx.fiber.dispose()
    }
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('9) 工具端到端：from 从执行上下文解析，伪造的 from 被忽略', async () => {
  const fixture = await boot()
  try {
    const sent = await fixture.run('agent_send', { to: 'a', text: 'hi', from: 'forged' }, fixture.root.agent)
    assert.equal(sent.isError, false)
    assert.match(sent.content, /^message msg-/)
    assert.match(sent.content, /from=p to=a  kind=direct  delivered=true  recorded=false/)
    const page = await fixture.service.inbox(fixture.a.agent.id)
    assert.equal(String(page.messages[0]?.from), 'p')

    // 非 agent 上下文（例如子代理外部直接调用）不能发消息。
    const noCaller = await fixture.run('agent_send', { to: 'a', text: 'x' })
    assert.equal(noCaller.isError, true)
    assert.match(noCaller.content, /must be called by an agent/)

    const broadcast = await fixture.run('agent_broadcast', { text: 'shout' }, fixture.a.agent)
    assert.equal(broadcast.isError, false)
    assert.match(broadcast.content, /^broadcast bcast-\d+-[0-9a-f]{6}  from=a  recipients=1$/m)
    assert.match(broadcast.content, /-> b  message=msg-/)

    const inbox = await fixture.run('agent_inbox', { offset: 0 }, fixture.b.agent)
    assert.equal(inbox.isError, false)
    assert.match(inbox.content, /^inbox b  offset=0 next=1 total=1$/m)
    assert.match(inbox.content, /shout/)
  } finally {
    await fixture.cleanup()
  }
})

test('10) 损坏的 inbox 行带行号报错，不会被跳过或静默合并', async () => {
  const fixture = await boot()
  try {
    await fixture.service.send(fixture.a.agent.id, fixture.b.agent.id, 'good')
    const journal = join(fixture.home, 'agent-messages', 'b.jsonl')
    // 模拟崩溃留下的半行（没有换行）。
    await appendFile(journal, '{"id":"broken"', 'utf8')
    await assert.rejects(() => fixture.service.inbox(fixture.b.agent.id), /is not valid JSON/)

    // 再发一条也不会把残片悄悄拼成一行合法数据：错误仍然可见。
    await fixture.service.send(fixture.a.agent.id, fixture.b.agent.id, 'second')
    await assert.rejects(() => fixture.service.inbox(fixture.b.agent.id), /is not valid JSON/)
  } finally {
    await fixture.cleanup()
  }
})
