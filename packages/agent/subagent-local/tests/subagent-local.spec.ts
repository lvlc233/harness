/**
 * 本地 subagent provider 的契约测试：默认 preset 读写、子 agent 与父作用域、
 * 子会话持久化、record 清理、多轮 send，以及 preset 的工具限制。
 *
 * 子 agent 的 driver 是测试桩：把每条投递写成 user/assistant 消息，不调用模型；
 * 持久化测试用临时 home，结束时删除。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import { brandString } from '@new-harness/brand'
import RecordStore from '@new-harness/record'
import type { RecordId } from '@new-harness/record'
import AgentRegistry from '@new-harness/agent'
import type { Agent, AgentDriver, AgentDriverHost, AgentHandle, AgentOptions } from '@new-harness/agent'
import type { InboxEntry } from '@new-harness/agent'
import ToolRegistry from '@new-harness/tools'
import { scopeOf } from '@new-harness/scope'
import { writePreset } from '@new-harness/preset'
import SessionPersistence, {
  listSessions,
  readSessionEvents,
} from '@new-harness/session-persistence-jsonl'
import {
  LocalSubagentProvider,
  readDefaultChildPreset,
  writeDefaultChildPreset,
} from '../src/index.ts'

/** subagent-local 交给 driver 工厂的负载；测试只关心绑定的 record。 */
interface LocalDriverPayload {
  readonly record?: string
}

/**
 * 回复桩：每条投递写一条 user 与一条 assistant，内容固定为 `reply:<输入>`。
 * provider 的结果取 record 最后一条 assistant 文本，所以这里也验证了取数口径。
 */
class ReplyDriver implements AgentDriver {
  private readonly ctx: Context
  private readonly recordId: string | undefined

  /**
   * @param ctx - 取 record 用的 context。
   * @param recordId - 该 driver 绑定的 record id；父 agent 可以不绑定。
   */
  constructor(ctx: Context, recordId: string | undefined) {
    this.ctx = ctx
    this.recordId = recordId
  }

  /**
   * @param _agent - 只读视图。
   * @param host - 取输入与上报空闲。
   */
  start(_agent: Agent, host: AgentDriverHost): void {
    void this.#run(host)
  }

  async #run(host: AgentDriverHost): Promise<void> {
    for (;;) {
      let entry: InboxEntry
      try {
        entry = await host.take()
      } catch {
        return
      }
      const record = this.recordId === undefined
        ? undefined
        : this.ctx.records.get(brandString<RecordId>(this.recordId))
      record?.append('user/message', { content: entry.content })
      record?.append('assistant/message', { content: `reply:${entry.content}` })
      host.idle()
    }
  }
}

/** boot 之后的观察面。 */
interface Booted {
  /** 挂好 records/agents/tools 的 context。 */
  readonly ctx: Context
  /** 临时 harness home。 */
  readonly home: string
  /** 被测的本地 provider。 */
  readonly provider: LocalSubagentProvider
  /** 只在持久化用例里挂载。 */
  readonly persistence: SessionPersistence | undefined
}

/**
 * 启动一个最小应用：records + agents + tools，provider 使用临时 home。
 * @param options - `persist` 为 true 时挂载 JSONL 持久化。
 * @returns context、home、provider 与可选 persistence。
 */
async function boot(options: { readonly persist?: boolean } = {}): Promise<Booted> {
  const home = await mkdtemp(join(tmpdir(), 'harness-subagent-local-'))
  const ctx = new Context()
  await ctx.use(RecordStore)
  await ctx.use(AgentRegistry)
  await ctx.use(ToolRegistry)
  ctx.agents.registerDriver((agentOptions: AgentOptions) => {
    const payload = agentOptions.driver as LocalDriverPayload | undefined
    return new ReplyDriver(ctx, payload?.record)
  })
  const persistence = options.persist === true
    ? new SessionPersistence(ctx, { home })
    : undefined
  const provider = new LocalSubagentProvider(ctx, {
    route: { provider: 'stub', model: 'stub-1' },
    home,
    root: home,
  })
  return { ctx, home, provider, persistence }
}

/**
 * 统一收尾：先销毁 handle，再拆 context，最后删临时 home。
 * @param app - 被测应用。
 * @param handles - 测试里额外创建的 agent handle。
 * @returns 供 `t.after()` 使用的清理函数。
 */
function cleanup(app: Booted, ...handles: AgentHandle[]): () => Promise<void> {
  return async () => {
    for (const handle of handles) await handle.dispose()
    await app.ctx.fiber.dispose()
    await rm(app.home, { recursive: true, force: true })
  }
}

test('1) 默认子 preset 写入后读回；写不存在的 preset 会报错', async (t) => {
  const app = await boot()
  t.after(cleanup(app))

  await writePreset(app.home, 'reader', '# reader\n')
  await writeDefaultChildPreset(app.home, 'reader')
  assert.equal(await readDefaultChildPreset(app.home), 'reader')

  await writeDefaultChildPreset(app.home, undefined)
  assert.equal(await readDefaultChildPreset(app.home), undefined)

  await assert.rejects(writeDefaultChildPreset(app.home, 'missing'), /not found/)
})

test('2) start 不传 preset 时用 subagent.json 的默认值，传入时以传入为准', async (t) => {
  const app = await boot()
  const parent = await app.ctx.agents.create({})
  t.after(cleanup(app, parent))

  await writePreset(app.home, 'reader', '# reader\n')
  await writePreset(app.home, 'writer', '# writer\n')
  await writeDefaultChildPreset(app.home, 'reader')

  const fallback = await app.provider.start({ parent: parent.agent, prompt: 'hi', depth: 1 })
  assert.equal(fallback.preset, 'reader')
  assert.equal((await fallback.result).content, 'reply:hi')
  await fallback.child.dispose()

  const explicit = await app.provider.start({ parent: parent.agent, prompt: 'hi', depth: 1, preset: 'writer' })
  assert.equal(explicit.preset, 'writer')
  await explicit.child.dispose()
})

test('3) start 创建的子 agent 有独立 record，销毁后 record 从 ctx.records 移除', async (t) => {
  const app = await boot()
  const parent = await app.ctx.agents.create({})
  t.after(cleanup(app, parent))
  assert.deepEqual(app.ctx.records.list(), [])

  const run = await app.provider.start({ parent: parent.agent, prompt: 'hi', depth: 1 })
  assert.equal((await run.result).content, 'reply:hi')
  const records = app.ctx.records.list()
  assert.equal(records.length, 1)
  const recordId = records[0]!.id
  assert.notEqual(String(recordId), String(parent.agent.id))

  await run.child.dispose()
  assert.equal(app.ctx.records.get(recordId), undefined)
  assert.deepEqual(app.ctx.records.list(), [])
})

test('4) 多轮 send 追加输入并返回新的结果，内容取 record 最后一条 assistant', async (t) => {
  const app = await boot()
  const parent = await app.ctx.agents.create({})
  t.after(cleanup(app, parent))

  const run = await app.provider.start({ parent: parent.agent, prompt: 'first', depth: 1 })
  assert.equal((await run.result).content, 'reply:first')

  const send = run.send
  assert.ok(send !== undefined, '本地 provider 应该支持多轮 send')
  const second = await send('second')
  assert.equal(second.content, 'reply:second')

  const record = app.ctx.records.list()[0]
  assert.ok(record !== undefined)
  assert.equal(record.deriveMessages().at(-1)?.content, 'reply:second')
  assert.equal(record.events().filter((event) => event.type === 'assistant/message').length, 2)
  await run.child.dispose()
})

test('5) 子会话 meta 记录 parent 父会话 id 与 preset 名', async (t) => {
  const app = await boot({ persist: true })
  const parent = await app.ctx.agents.create({})
  t.after(cleanup(app, parent))
  const persistence = app.persistence
  assert.ok(persistence !== undefined)
  await writePreset(app.home, 'reader', '# reader\n')
  const parentSession = await persistence.open()

  const run = await app.provider.start({
    parent: parent.agent,
    prompt: 'kid',
    depth: 1,
    parentSessionId: parentSession.sessionId,
    preset: 'reader',
  })
  await run.result
  await persistence.flush()

  const sessions = await listSessions(app.home)
  const child = sessions.find((session) => session.title?.startsWith('subagent '))
  assert.ok(child !== undefined, '子会话应出现在会话列表里')
  assert.equal(child.parent, parentSession.sessionId)
  assert.equal(child.preset, 'reader')
  await run.child.dispose()
  await persistence.flush()
})

test('6) 子会话 JSONL 收录子 agent 的消息事件', async (t) => {
  const app = await boot({ persist: true })
  const parent = await app.ctx.agents.create({})
  t.after(cleanup(app, parent))
  const persistence = app.persistence
  assert.ok(persistence !== undefined)

  const run = await app.provider.start({ parent: parent.agent, prompt: 'kid', depth: 1 })
  await run.result
  await persistence.flush()

  const sessions = await listSessions(app.home)
  const child = sessions.find((session) => session.title?.startsWith('subagent '))
  assert.ok(child !== undefined, '子会话应出现在会话列表里')
  const events = await readSessionEvents(app.home, child.id)
  assert.deepEqual(events.map((event) => event.type), ['user/message', 'assistant/message'])
  await run.child.dispose()
  await persistence.flush()
})

test('7) 子 agent 的 scope 父链指向父 agent 的 scope', async (t) => {
  const app = await boot()
  const parent = await app.ctx.agents.create({})
  t.after(cleanup(app, parent))

  const run = await app.provider.start({ parent: parent.agent, prompt: 'hi', depth: 1 })
  await run.result
  // 比较 key 而不是 Scope 实例：断言失败时基本信息可读，不会去 inspect cordis context。
  assert.equal(scopeOf(run.child.agent.ctx)?.parent?.key, scopeOf(parent.agent.ctx)?.key)
  await run.child.dispose()
})

test('8) preset tools.allow 限制子 agent 的 scopedTools：未允许的工具不可见也不可执行', async (t) => {
  const app = await boot()
  const parent = await app.ctx.agents.create({})
  t.after(cleanup(app, parent))
  app.ctx.tools.declare({
    name: 'read-tool',
    description: 'read',
    parameters: { type: 'object' },
    execute: () => ({ content: 'read' }),
  })
  app.ctx.tools.declare({
    name: 'write-tool',
    description: 'write',
    parameters: { type: 'object' },
    execute: () => ({ content: 'write' }),
  })
  await writePreset(app.home, 'limited', '---\ntools:\n  allow: [read-tool]\n---\nlimited child\n')

  const run = await app.provider.start({ parent: parent.agent, prompt: 'hi', depth: 1, preset: 'limited' })
  await run.result
  const scoped = run.child.agent.scopedTools
  assert.ok(scoped !== undefined)
  assert.deepEqual(scoped.schemas().map((schema) => schema.name), ['read-tool'])

  const execution = await scoped.execute([
    { callId: 'c1', name: 'read-tool', arguments: '{}' },
    { callId: 'c2', name: 'write-tool', arguments: '{}' },
  ])
  assert.equal(execution.results[0]?.isError, false)
  assert.equal(execution.results[0]?.content, 'read')
  assert.equal(execution.results[1]?.isError, true)
  assert.match(execution.results[1]?.content ?? '', /not available in this scope/)
  await run.child.dispose()
})

test('9) preset readOnlyTools 只放行只读工具', async (t) => {
  const app = await boot()
  const parent = await app.ctx.agents.create({})
  t.after(cleanup(app, parent))
  app.ctx.tools.declare({
    name: 'read_file',
    description: 'read',
    parameters: { type: 'object' },
    execute: () => ({ content: 'read' }),
  })
  app.ctx.tools.declare({
    name: 'write_file',
    description: 'write',
    parameters: { type: 'object' },
    execute: () => ({ content: 'write' }),
  })
  await writePreset(app.home, 'locked', '---\nreadOnlyTools: true\n---\nread only child\n')

  const run = await app.provider.start({ parent: parent.agent, prompt: 'hi', depth: 1, preset: 'locked' })
  await run.result
  const scoped = run.child.agent.scopedTools
  assert.ok(scoped !== undefined)
  assert.deepEqual(scoped.schemas().map((schema) => schema.name), ['read_file'])

  const execution = await scoped.execute([{ callId: 'c1', name: 'write_file', arguments: '{}' }])
  assert.equal(execution.results[0]?.isError, true)
  assert.match(execution.results[0]?.content ?? '', /not available in this scope/)
  await run.child.dispose()
})
