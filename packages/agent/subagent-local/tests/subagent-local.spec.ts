/**
 * 本地 subagent provider 的契约测试：模式解析与传给子 agent 的绑定、子 agent 与
 * 父作用域、子会话持久化、record 清理与多轮 send。
 *
 * 子 agent 的 driver 是测试桩：把每条投递写成 user/assistant 消息，不调用模型；
 * 持久化测试用临时 home，结束时删除。模式由 provider 按 home 解析（内置或
 * `<home>/modes/<id>.md`），本文件只断言“解析出的 id 进了子 agent 绑定”，
 * 不重复 loop 的模式执行细节。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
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
import { chainOf } from '@new-harness/scope'
import SessionPersistence, {
  listSessions,
  readSessionEvents,
  readSessionMeta,
} from '@new-harness/session-persistence-jsonl'
import { LocalSubagentProvider } from '../src/index.ts'

/** subagent-local 交给 driver 工厂的负载；测试关心 record、模式与系统提示词。 */
interface LocalDriverPayload {
  readonly record?: string
  readonly mode?: { readonly id?: string }
  readonly systemPrompt?: string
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
  /** 每个子 agent 的 driver 负载，按创建顺序。 */
  readonly payloads: LocalDriverPayload[]
  /** 只在持久化用例里挂载。 */
  readonly persistence: SessionPersistence | undefined
}

/**
 * 启动一个最小应用：records + agents + tools，provider 使用临时 home。
 * @param options - `persist` 为 true 时挂载 JSONL 持久化；`defaultMode` 传给 provider。
 * @returns context、home、provider、driver 负载与可选 persistence。
 */
async function boot(options: {
  readonly persist?: boolean
  readonly defaultMode?: string
} = {}): Promise<Booted> {
  const home = await mkdtemp(join(tmpdir(), 'harness-subagent-local-'))
  const ctx = new Context()
  await ctx.use(RecordStore)
  await ctx.use(AgentRegistry)
  await ctx.use(ToolRegistry)
  const payloads: LocalDriverPayload[] = []
  ctx.agents.registerDriver((agentOptions: AgentOptions) => {
    const payload = agentOptions.driver as LocalDriverPayload | undefined
    if (payload !== undefined) payloads.push(payload)
    return new ReplyDriver(ctx, payload?.record)
  })
  const persistence = options.persist === true
    ? new SessionPersistence(ctx, { home })
    : undefined
  const provider = new LocalSubagentProvider(ctx, {
    route: { provider: 'stub', model: 'stub-1' },
    home,
    root: home,
    ...(options.defaultMode === undefined ? {} : { defaultMode: options.defaultMode }),
  })
  return { ctx, home, provider, payloads, persistence }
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

/** 写一个自定义模式文件。 */
async function writeModeFile(home: string, id: string, prompt: string): Promise<void> {
  await mkdir(join(home, 'modes'), { recursive: true })
  await writeFile(join(home, 'modes', `${id}.md`), [
    '---',
    `id: ${id}`,
    `description: ${id} mode`,
    'capabilities:',
    '  model:',
    '    required: true',
    'organization: single',
    '---',
    '',
    prompt,
    '',
  ].join('\n'), 'utf8')
}

test('1) 没有请求模式时用内置 react，并把 mode 与 prompt 交给子 agent 绑定', async (t) => {
  const app = await boot()
  const parent = await app.ctx.agents.create({})
  t.after(cleanup(app, parent))

  const run = await app.provider.start({ parent: parent.agent, prompt: 'hi', depth: 1 })
  assert.equal((await run.result).content, 'reply:hi')
  assert.equal(app.payloads.at(-1)?.mode?.id, 'react')
  assert.match(app.payloads.at(-1)?.systemPrompt ?? '', /Work step by step/)
  await run.child.dispose()
})

test('2) provider.defaultMode 决定子模式；start 的 mode 覆盖缺省', async (t) => {
  const app = await boot({ defaultMode: 'chat' })
  const parent = await app.ctx.agents.create({})
  t.after(cleanup(app, parent))

  const fallback = await app.provider.start({ parent: parent.agent, prompt: 'hi', depth: 1 })
  await fallback.result
  assert.equal(app.payloads.at(-1)?.mode?.id, 'chat')
  await fallback.child.dispose()

  await writeModeFile(app.home, 'review', 'Review the diff.')
  const explicit = await app.provider.start({ parent: parent.agent, prompt: 'hi', depth: 1, mode: 'review' })
  await explicit.result
  assert.equal(app.payloads.at(-1)?.mode?.id, 'review')
  assert.match(app.payloads.at(-1)?.systemPrompt ?? '', /Review the diff\./)
  await explicit.child.dispose()
})

test('3) 未知模式让这次 start 失败关闭，不静默回落到 react', async (t) => {
  const app = await boot({ defaultMode: 'missing-mode' })
  const parent = await app.ctx.agents.create({})
  t.after(cleanup(app, parent))

  await assert.rejects(
    () => app.provider.start({ parent: parent.agent, prompt: 'hi', depth: 1 }),
    /unknown agent mode "missing-mode"/,
  )
})

test('4) start 创建的子 agent 有独立 record，销毁后 record 从 ctx.records 移除', async (t) => {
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

test('5) 多轮 send 追加输入并返回新的结果，内容取 record 最后一条 assistant', async (t) => {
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

test('6) 子会话 meta 记录 parent 父会话 id 与 mode id', async (t) => {
  const app = await boot({ persist: true })
  const parent = await app.ctx.agents.create({})
  t.after(cleanup(app, parent))
  const persistence = app.persistence
  assert.ok(persistence !== undefined)
  const parentSession = await persistence.open()

  const run = await app.provider.start({
    parent: parent.agent,
    prompt: 'kid',
    depth: 1,
    parentSessionId: parentSession.sessionId,
    mode: 'chat',
  })
  await run.result
  await persistence.flush()

  const sessions = await listSessions(app.home)
  const child = sessions.find((session) => session.title?.startsWith('subagent '))
  assert.ok(child !== undefined, '子会话应出现在会话列表里')
  assert.equal(child.parent, parentSession.sessionId)
  const meta = await readSessionMeta(app.home, child.id)
  assert.equal(meta.mode, 'chat')
  await run.child.dispose()
  await persistence.flush()
})

test('7) 子会话 JSONL 收录子 agent 的消息事件', async (t) => {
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

test('8) 子 agent 的域嵌在父 agent 的域下', async (t) => {
  const app = await boot()
  const parent = await app.ctx.agents.create({})
  t.after(cleanup(app, parent))

  const run = await app.provider.start({ parent: parent.agent, prompt: 'hi', depth: 1 })
  await run.result
  // 按 Scope 对象比较身份：near → far 的第二项必须是父 agent 的域。
  const chain = chainOf(run.child.agent.scope)
  assert.equal(chain[0], run.child.agent.scope)
  assert.equal(chain[1], parent.agent.scope)
  await run.child.dispose()
})
