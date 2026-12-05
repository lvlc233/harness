import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import AgentRegistry from '@new-harness/agent'
import AgentRelationRegistry from '@new-harness/agent-relation'
import ToolRegistry from '@new-harness/tools'
import RecordStore from '@new-harness/record'
import { mountAgentMessages } from '@new-harness/agent-messages'
import { createHarness } from '@new-harness/base'
import { brandString } from '@new-harness/brand'
import type { Agent, AgentId } from '@new-harness/agent'
import type { CallId } from '@new-harness/record'

// --- 夹具 -------------------------------------------------------------------

interface DriverHostView {
  takeInjected(): readonly { readonly content: string; readonly source?: string; readonly at: number }[]
}

interface MessagingSetup {
  readonly ctx: Context
  readonly home: string
  agents: Map<string, Agent>
  hosts: Map<string, DriverHostView>
  create(name: string): Promise<Agent>
  dispose(): Promise<void>
}

/**
 * 公开服务的最小组合：agents + records + tools + agentRelations + agentMessages。
 * driver 永远不 take()，所以 agent 停在 idle；测试可以拿 host 手动 takeInjected()。
 */
async function setup(home: string): Promise<MessagingSetup> {
  const ctx = new Context()
  await ctx.use(AgentRegistry)
  await ctx.use(RecordStore)
  await ctx.use(ToolRegistry)
  await ctx.use(AgentRelationRegistry)
  const hosts = new Map<string, DriverHostView>()
  ctx.agents.registerDriver(() => ({
    start(agent, host) {
      hosts.set(String(agent.id), host)
    },
  }))
  const unmount = mountAgentMessages(ctx, { home })
  const agents = new Map<string, Agent>()
  return {
    ctx,
    home,
    agents,
    hosts,
    async create(name) {
      const agent = (await ctx.agents.create({ id: brandString<AgentId>(name) })).agent
      agents.set(name, agent)
      return agent
    },
    async dispose() {
      unmount()
      await ctx.fiber.dispose()
    },
  }
}

function tempHome(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

function cleanup(home: string): void {
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
}

function callId(raw: string): CallId {
  return brandString<CallId>(raw)
}

async function runTool(
  ctx: Context,
  name: string,
  args: unknown,
  agent?: Agent,
): Promise<{ content: string; isError: boolean }> {
  const execution = await ctx.tools.execute(
    [{ callId: callId(`call-${name}-${Math.random().toString(36).slice(2)}`), name, arguments: JSON.stringify(args) }],
    agent === undefined ? undefined : { agent },
  )
  const result = execution.results[0]!
  return { content: result.content, isError: result.isError }
}

// --- 用例 -------------------------------------------------------------------

test('默认组合挂载三条消息工具与 ctx.agentMessages，并把发送镜像成 agent/message 审计', { timeout: 60_000 }, async () => {
  const home = tempHome('dsh-msg-default-')
  const harness = await createHarness({
    cwd: home,
    home,
    llmFactory: () => ({
      async *stream() {
        yield { type: 'done' as const, finishReason: 'stop' as const }
      },
    }),
  })
  try {
    assert.ok(harness.ctx.agentMessages, 'default composition must mount ctx.agentMessages')
    const names = harness.ctx.tools.schemas().map((schema) => schema.name)
    for (const name of ['agent_send', 'agent_broadcast', 'agent_inbox']) {
      assert.ok(names.includes(name), `default composition must mount ${name}`)
    }

    const root = harness.agent.agent
    assert.equal(root.sessionId, harness.sessionId, 'the harness root agent is session-bound')

    const child = (await harness.ctx.agents.create({ id: brandString<AgentId>('audit-child') })).agent
    harness.ctx.agentRelations.link(root.id, child.id)

    const result = await runTool(
      harness.ctx,
      'agent_send',
      { from: 'forged-root', to: child.id, text: 'audit-hello' },
      root,
    )
    assert.equal(result.isError, false)
    assert.match(result.content, new RegExp(`^message \\S+  from=${String(root.id)} to=${String(child.id)}  kind=direct  delivered=true`))
    assert.match(result.content, /recorded=true/)

    const inbox = await harness.ctx.agentMessages.inbox(child.id)
    assert.equal(inbox.total, 1)
    assert.equal(inbox.messages[0]!.from, String(root.id))
    assert.equal(inbox.messages[0]!.text, 'audit-hello')

    const audit = harness.record.events().find((event) => event.type === 'agent/message')
    assert.ok(audit, 'the sending session record must carry an agent/message audit event')
    const payload: any = audit!.data
    assert.equal(payload.id, inbox.messages[0]!.id)
    assert.equal(payload.from, String(root.id))
    assert.equal(payload.to, String(child.id))
    assert.equal(payload.kind, 'direct')
    assert.equal(payload.text, 'audit-hello')

    // agent/message 没有投影：审计事件不进任何模型历史，也不开新 turn。
    assert.deepEqual(harness.record.deriveMessages(), [])
    assert.equal(harness.record.events().filter((event) => event.type === 'turn/start').length, 0)
  } finally {
    await harness.dispose()
    cleanup(home)
  }
})

test('parent→child 直发：工具返回 delivered/recorded，inbox 按 offset 读且重复读幂等', { timeout: 60_000 }, async () => {
  const home = tempHome('dsh-msg-direct-')
  const messaging = await setup(home)
  try {
    const parent = await messaging.create('parent')
    const child = await messaging.create('child')
    messaging.ctx.agentRelations.link(parent.id, child.id)

    const sent = await runTool(
      messaging.ctx,
      'agent_send',
      { to: child.id, text: 'hello-direct' },
      parent,
    )
    assert.equal(sent.isError, false)
    assert.match(sent.content, new RegExp(`from=${String(parent.id)} to=${String(child.id)}  kind=direct  delivered=true`))
    // 没有 session 绑定的发送方仍需报告 recorded 字段，但这里没有可写的 session record。
    assert.match(sent.content, /recorded=false/)

    const inboxTool = await runTool(messaging.ctx, 'agent_inbox', { offset: 0 }, child)
    assert.equal(inboxTool.isError, false)
    assert.match(inboxTool.content, new RegExp(`^inbox ${String(child.id)}  offset=0 next=1 total=1`))
    assert.match(inboxTool.content, new RegExp(`\\[0\\] from=${String(parent.id)} kind=direct`))
    assert.match(inboxTool.content, /hello-direct/)

    await messaging.ctx.agentMessages.send(parent.id, child.id, 'second-direct')

    const page1 = await messaging.ctx.agentMessages.inbox(child.id, { offset: 0, limit: 1 })
    const page1Again = await messaging.ctx.agentMessages.inbox(child.id, { offset: 0, limit: 1 })
    assert.deepEqual(page1Again.messages, page1.messages, 'reading the same offset is idempotent')
    assert.equal(page1.offset, 0)
    assert.equal(page1.nextOffset, 1)
    assert.equal(page1.total, 2)
    assert.equal(page1.messages[0]!.text, 'hello-direct')

    const page2 = await messaging.ctx.agentMessages.inbox(child.id, { offset: page1.nextOffset })
    assert.equal(page2.offset, 1)
    assert.equal(page2.messages.length, 1)
    assert.equal(page2.messages[0]!.text, 'second-direct')
    assert.equal(page2.nextOffset, 2)

    const pastEnd = await messaging.ctx.agentMessages.inbox(child.id, { offset: 2 })
    assert.equal(pastEnd.messages.length, 0)
    assert.equal(pastEnd.total, 2)
  } finally {
    await messaging.dispose()
    cleanup(home)
  }
})

test('sibling broadcast：只到同父兄弟，各自独立 id、共享 broadcastId，不碰自己/父/孩子/另一棵树', { timeout: 60_000 }, async () => {
  const home = tempHome('dsh-msg-broadcast-')
  const messaging = await setup(home)
  try {
    const root = await messaging.create('root')
    const parent = await messaging.create('parent')
    const uncleA = await messaging.create('uncle-a')
    const uncleB = await messaging.create('uncle-b')
    const child = await messaging.create('child')
    const otherRoot = await messaging.create('other-root')
    const cousin = await messaging.create('cousin')
    messaging.ctx.agentRelations.link(root.id, parent.id)
    messaging.ctx.agentRelations.link(root.id, uncleA.id)
    messaging.ctx.agentRelations.link(root.id, uncleB.id)
    messaging.ctx.agentRelations.link(parent.id, child.id)
    messaging.ctx.agentRelations.link(otherRoot.id, cousin.id)

    const broadcast = await messaging.ctx.agentMessages.broadcast(parent.id, 'to-siblings')
    assert.equal(broadcast.from, String(parent.id))
    assert.equal(broadcast.recipients.length, 2)
    assert.deepEqual(
      broadcast.recipients.map((recipient) => recipient.message.to).sort(),
      [uncleA.id, uncleB.id].map(String).sort(),
    )
    assert.equal(new Set(broadcast.recipients.map((recipient) => recipient.message.id)).size, 2)
    for (const recipient of broadcast.recipients) {
      assert.equal(recipient.message.kind, 'broadcast')
      assert.equal(recipient.message.broadcastId, broadcast.id)
      assert.equal(recipient.message.text, 'to-siblings')
    }

    const inboxA = await messaging.ctx.agentMessages.inbox(uncleA.id)
    const inboxB = await messaging.ctx.agentMessages.inbox(uncleB.id)
    assert.equal(inboxA.total, 1)
    assert.equal(inboxB.total, 1)
    assert.equal(inboxA.messages[0]!.broadcastId, broadcast.id)
    assert.equal(inboxB.messages[0]!.broadcastId, broadcast.id)

    for (const untouched of [root, parent, child, otherRoot, cousin]) {
      const page = await messaging.ctx.agentMessages.inbox(untouched.id)
      assert.equal(page.total, 0, `broadcast must not reach ${String(untouched.id)}`)
    }

    const toolBroadcast = await runTool(messaging.ctx, 'agent_broadcast', { text: 'tool-broadcast' }, parent)
    assert.equal(toolBroadcast.isError, false)
    assert.match(toolBroadcast.content, /^broadcast \S+  from=parent  recipients=2/)
    assert.match(toolBroadcast.content, /-> uncle-a  message=\S+  delivered=true/)
    assert.match(toolBroadcast.content, /-> uncle-b  message=\S+  delivered=true/)

    // 根 agent 没有父：没有兄弟可言；有父但无兄弟也必须明确报错。
    await assert.rejects(messaging.ctx.agentMessages.broadcast(root.id, 'nope'), /has no parent/)
    const lonelyRoot = await messaging.create('lonely-root')
    const onlyChild = await messaging.create('only-child')
    messaging.ctx.agentRelations.link(lonelyRoot.id, onlyChild.id)
    await assert.rejects(messaging.ctx.agentMessages.broadcast(onlyChild.id, 'nope'), /no live siblings/)
  } finally {
    await messaging.dispose()
    cleanup(home)
  }
})

test('跨树 / 未知 agent / 给自己：明确报错且不写 inbox', { timeout: 60_000 }, async () => {
  const home = tempHome('dsh-msg-errors-')
  const messaging = await setup(home)
  try {
    const root = await messaging.create('root')
    const parent = await messaging.create('parent')
    const child = await messaging.create('child')
    const otherRoot = await messaging.create('other-root')
    const cousin = await messaging.create('cousin')
    messaging.ctx.agentRelations.link(root.id, parent.id)
    messaging.ctx.agentRelations.link(parent.id, child.id)
    messaging.ctx.agentRelations.link(otherRoot.id, cousin.id)

    await assert.rejects(
      messaging.ctx.agentMessages.send(parent.id, cousin.id, 'cross-tree'),
      /different trees/,
    )
    await assert.rejects(
      messaging.ctx.agentMessages.send(parent.id, brandString<AgentId>('ghost'), 'unknown'),
      /unknown agent "ghost"/,
    )
    await assert.rejects(
      messaging.ctx.agentMessages.send(parent.id, parent.id, 'self'),
      /cannot message itself/,
    )

    for (const untouched of [parent, child, cousin]) {
      const page = await messaging.ctx.agentMessages.inbox(untouched.id)
      assert.equal(page.total, 0, `rejected sends must not write ${String(untouched.id)}'s inbox`)
    }

    const crossTool = await runTool(
      messaging.ctx,
      'agent_send',
      { to: cousin.id, text: 'cross-tree-tool' },
      parent,
    )
    assert.equal(crossTool.isError, true)
    assert.match(crossTool.content, /different trees/)

    const cousinInbox = await messaging.ctx.agentMessages.inbox(cousin.id)
    assert.equal(cousinInbox.total, 0)
  } finally {
    await messaging.dispose()
    cleanup(home)
  }
})

test('持久化 inbox：同一 home 新开 harness 按键读回，journal 行号就是 offset', { timeout: 60_000 }, async () => {
  const home = tempHome('dsh-msg-persist-')
  const first = await setup(home)
  let second: MessagingSetup | undefined
  try {
    const parent = await first.create('parent')
    const child = await first.create('child')
    first.ctx.agentRelations.link(parent.id, child.id)
    const one = await first.ctx.agentMessages.send(parent.id, child.id, 'persisted-one')
    const two = await first.ctx.agentMessages.send(parent.id, child.id, 'persisted-two')

    const journalPath = join(home, 'agent-messages', `${String(child.id)}.jsonl`)
    const lines = readFileSync(journalPath, 'utf8').trim().split(/\r?\n/)
    assert.equal(lines.length, 2)
    assert.equal(JSON.parse(lines[0]!).id, one.message.id)
    assert.equal(JSON.parse(lines[0]!).text, 'persisted-one')
    assert.equal(JSON.parse(lines[1]!).id, two.message.id)

    await first.dispose()

    second = await setup(home)
    const page = await second.ctx.agentMessages.inbox(child.id)
    assert.equal(page.total, 2)
    assert.deepEqual(
      page.messages.map((message) => message.id),
      [one.message.id, two.message.id],
    )

    const secondPage = await second.ctx.agentMessages.inbox(child.id, { offset: 1 })
    assert.equal(secondPage.offset, 1)
    assert.equal(secondPage.messages.length, 1)
    assert.equal(secondPage.messages[0]!.id, two.message.id)
    // offset 1 对应 journal 的第 2 行。
    assert.equal(JSON.parse(lines[1]!).id, secondPage.messages[0]!.id)

    const unknown = await second.ctx.agentMessages.inbox(brandString<AgentId>('never-existed'))
    assert.equal(unknown.total, 0)
    assert.deepEqual(unknown.messages, [])
  } finally {
    if (second !== undefined) await second.dispose()
    cleanup(home)
  }
})

test('消息注入不唤醒模型：phase 保持 idle、没有新 turn，注入与 inbox 是两条可见路径', { timeout: 60_000 }, async () => {
  const home = tempHome('dsh-msg-inject-')
  const messaging = await setup(home)
  try {
    const parent = await messaging.create('parent')
    const child = await messaging.create('child')
    messaging.ctx.agentRelations.link(parent.id, child.id)
    assert.equal(child.phase, 'idle')

    const sent = await messaging.ctx.agentMessages.send(parent.id, child.id, 'quiet-message')
    assert.equal(sent.message.delivered, true, 'delivered means the pre-step injection was queued')
    assert.equal(child.phase, 'idle', 'a message must not wake the recipient')

    const host = messaging.hosts.get(String(child.id))
    assert.ok(host, 'the fake driver exposes its host')
    const injected = host!.takeInjected()
    assert.equal(injected.length, 1)
    assert.match(
      injected[0]!.content,
      new RegExp(`^\\[agent message\\] from=${String(parent.id)} to=${String(child.id)} kind=direct id=${sent.message.id}`),
    )
    assert.ok(injected[0]!.content.endsWith('quiet-message'))
    assert.equal(injected[0]!.source, 'agent-message')
    assert.deepEqual(host!.takeInjected(), [])

    // pull 路径独立：注入已经被消费，inbox 里仍是同一条消息（允许看到两次）。
    const page = await messaging.ctx.agentMessages.inbox(child.id)
    assert.equal(page.total, 1)
    assert.equal(page.messages[0]!.id, sent.message.id)

    assert.equal(child.phase, 'idle')
    assert.equal(messaging.ctx.records.list().length, 0, 'no record means no turn was opened')
    assert.equal(parent.phase, 'idle')
  } finally {
    await messaging.dispose()
    cleanup(home)
  }
})

test('工具 from 只来自执行上下文：伪造 from 被忽略，无 agent 上下文报错', { timeout: 60_000 }, async () => {
  const home = tempHome('dsh-msg-from-')
  const messaging = await setup(home)
  try {
    const parent = await messaging.create('parent')
    const child = await messaging.create('child')
    messaging.ctx.agentRelations.link(parent.id, child.id)

    const forged = await runTool(
      messaging.ctx,
      'agent_send',
      { from: 'forged-sender', to: child.id, text: 'from-context' },
      parent,
    )
    assert.equal(forged.isError, false)
    assert.match(forged.content, new RegExp(`from=${String(parent.id)} to=${String(child.id)}`))
    assert.ok(!forged.content.includes('forged-sender'))

    const inbox = await messaging.ctx.agentMessages.inbox(child.id)
    assert.equal(inbox.total, 1)
    assert.equal(inbox.messages[0]!.from, String(parent.id))
    assert.notEqual(inbox.messages[0]!.from, 'forged-sender')

    const noAgent = await runTool(messaging.ctx, 'agent_send', { to: child.id, text: 'no-caller' })
    assert.equal(noAgent.isError, true)
    assert.match(noAgent.content, /must be called by an agent/)
    assert.equal((await messaging.ctx.agentMessages.inbox(child.id)).total, 1, 'a rejected call writes nothing')

    // 同一个工具在 child 的上下文里执行时，from 就是 child（父/子方向都允许）。
    const upward = await runTool(messaging.ctx, 'agent_send', { to: parent.id, text: 'upward' }, child)
    assert.equal(upward.isError, false)
    assert.match(upward.content, new RegExp(`from=${String(child.id)} to=${String(parent.id)}`))
    const parentInbox = await messaging.ctx.agentMessages.inbox(parent.id)
    assert.equal(parentInbox.total, 1)
    assert.equal(parentInbox.messages[0]!.from, String(child.id))
  } finally {
    await messaging.dispose()
    cleanup(home)
  }
})
