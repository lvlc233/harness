/**
 * base 组装的契约测试：一轮对话、文件工具、持久化恢复与继续对话。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHarness } from '../src/index.ts'
import { replayRequests } from '@new-harness/loop'
import { chainOf } from '@new-harness/scope'
import { listSessions } from '@new-harness/session-persistence-jsonl'
import { readOnlyToolsPolicy } from '@new-harness/tool-policy'
import type { ChatRequest, LlmContent, ProviderFactory } from '@new-harness/llm'

/** 每次调用固定回一段文本的 provider。 */
const say = (text: string): ProviderFactory => () => ({
  async *stream() {
    yield { type: 'text-delta', text }
    yield { type: 'done', finishReason: 'stop' }
  },
})

/**
 * 把消息正文压成文本，供测试做字符串断言。
 * @param content - 消息正文；字符串或内容块数组。
 * @returns 字符串本身，或文本块拼起来的内容。
 */
function textOf(content: LlmContent | undefined): string {
  if (typeof content === 'string') return content
  return (content ?? []).map((block) => (block.type === 'text' ? block.text : '')).join('')
}

/**
 * 建一个临时 cwd 与 home。
 * @returns 两个目录。
 */
async function dirs() {
  return {
    cwd: await mkdtemp(join(tmpdir(), 'harness-base-cwd-')),
    home: await mkdtemp(join(tmpdir(), 'harness-base-home-')),
  }
}

test('1) 一轮对话写入 record，文件工具可用', async () => {
  const { cwd, home } = await dirs()
  const harness = await createHarness({ cwd, home, llmFactory: say('hello') })
  harness.agent.send({ content: 'hi' })
  await harness.agent.whenIdle()
  const messages = harness.record.deriveMessages()
  assert.deepEqual(messages, [
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'hello' },
  ])

  const execution = await harness.ctx.tools.execute([
    { callId: 'c1', name: 'write_file', arguments: JSON.stringify({ path: 'a.txt', content: 'x' }) },
  ])
  assert.equal(execution.results[0]?.isError, false)
  assert.equal(await readFile(join(cwd, 'a.txt'), 'utf8'), 'x')
  await harness.dispose()
})

test('2) dispose 后 resume 恢复历史并继续对话', async () => {
  const { cwd, home } = await dirs()
  const first = await createHarness({ cwd, home, llmFactory: say('one') })
  first.agent.send({ content: 'first' })
  await first.agent.whenIdle()
  const firstSession = first.sessionId
  await first.dispose()

  const second = await createHarness({ cwd, home, resume: true, llmFactory: say('two') })
  assert.equal(second.sessionId, firstSession)
  second.agent.send({ content: 'second' })
  await second.agent.whenIdle()
  assert.deepEqual(second.record.deriveMessages(), [
    { role: 'user', content: 'first' },
    { role: 'assistant', content: 'one' },
    { role: 'user', content: 'second' },
    { role: 'assistant', content: 'two' },
  ])
  await second.dispose()
})

test('3) 指定不存在的 sessionId 时新建该会话', async () => {
  const { cwd, home } = await dirs()
  const harness = await createHarness({ cwd, home, sessionId: 'fixed', llmFactory: say('ok') })
  assert.equal(harness.sessionId, 'fixed')
  assert.equal(harness.record.id, 'fixed')
  await harness.dispose()
})

test('3b) resume 指定不存在的 sessionId 时报错，不新建空会话', async () => {
  const { cwd, home } = await dirs()
  await assert.rejects(
    () => createHarness({ cwd, home, resume: true, sessionId: 'missing', llmFactory: say('no') }),
    /session "missing" does not exist; resume requires an existing session/,
  )
})

test('4) loop 在轮次中发出文本增量', async () => {
  const { cwd, home } = await dirs()
  const harness = await createHarness({ cwd, home, llmFactory: say('hello') })
  const deltas: string[] = []
  harness.ctx.on('loop/delta', (_agent, text) => deltas.push(text))
  harness.agent.send({ content: 'hi' })
  await harness.agent.whenIdle()
  assert.deepEqual(deltas.join(''), 'hello')
  await harness.dispose()
})
test('5) compactNow 只在空闲时执行；没有可压跨度时返回 nothing-to-compact', async () => {
  const { cwd, home } = await dirs()
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const factory: ProviderFactory = () => ({
    async *stream() {
      await gate
      yield { type: 'text-delta', text: 'ok' }
      yield { type: 'done', finishReason: 'stop' }
    },
  })
  const harness = await createHarness({ cwd, home, llmFactory: factory })
  try {
    harness.agent.send({ content: 'hi' })
    // 轮在跑：手动入口不排队、不等空闲，直接报 busy。
    assert.deepEqual(await harness.compactNow(), { outcome: 'busy', reason: 'agent-not-idle' })
    release()
    await harness.agent.whenIdle()
    // 手动入口不受阈值门约束，但只有一条轮的历史撑不起保留量，没有可安全替换的
    // 跨度：返回 nothing-to-compact（不是 below-threshold），不写压缩事件。
    assert.deepEqual(await harness.compactNow(), { outcome: 'nothing', reason: 'nothing-to-compact' })
    assert.equal(harness.record.events().some((event) => event.type.startsWith('compaction/')), false)
  } finally {
    await harness.dispose()
  }
})

test('5b) compactNow 低于阈值也执行，写入检查点', async () => {
  const { cwd, home } = await dirs()
  // 不写 profile：行自带缺省预算（DEFAULT_HISTORY_BUDGET_TOKENS）。三轮长消息
  // 的历史低于阈值、但高于保留量，所以自动压缩不会在播种子时触发，手动入口照样压。
  const harness = await createHarness({ cwd, home, llmFactory: say('ok') })
  try {
    for (let index = 0; index < 3; index += 1) {
      harness.agent.send({ content: `message ${index} ${'x'.repeat(20_000)}` })
      await harness.agent.whenIdle()
    }
    // 种子里没有自动压缩：历史还在阈值以下。
    assert.equal(
      harness.record.events().some((event) => event.type === 'compaction/checkpoint'),
      false,
    )
    const outcome = await harness.compactNow()
    assert.equal(outcome.outcome, 'applied')
    assert.ok(outcome.outcome === 'applied' && outcome.historyAfterTokens < outcome.historyBeforeTokens)
    // 检查点写进日志：派生历史的第一条变成检查点消息。
    const checkpoints = harness.record.events().filter((event) => event.type === 'compaction/checkpoint')
    assert.equal(checkpoints.length, 1)
    assert.match(String(harness.record.deriveMessages()[0]?.content), /上下文检查点/)
  } finally {
    await harness.dispose()
  }
})
test('6) title 选项写入会话元数据', async () => {
  const { cwd, home } = await dirs()
  const harness = await createHarness({ cwd, home, title: 'Named Session', llmFactory: say('ok') })
  await harness.dispose()
  const sessions = await listSessions(home)
  assert.equal(sessions[0]?.title, 'Named Session')
})
test('7) ask 选项注册 ask_user 并返回回答', async () => {
  const { cwd, home } = await dirs()
  const harness = await createHarness({
    cwd,
    home,
    llmFactory: say('ok'),
    ask: (request) => `answer:${request.question}`,
  })
  const execution = await harness.ctx.tools.execute([
    { callId: 'c1', name: 'ask_user', arguments: JSON.stringify({ question: 'color?' }) },
  ])
  assert.equal(execution.results[0]?.isError, false)
  assert.equal(execution.results[0]?.content, 'answer:color?')
  await harness.dispose()
})
test('8) AGENTS.md 进入 system prompt', async () => {
  const { cwd, home } = await dirs()
  await writeFile(join(cwd, 'AGENTS.md'), 'PROJECT RULE: use tabs.', 'utf8')
  const requests: ChatRequest[] = []
  const factory: ProviderFactory = () => ({
    async *stream(request) {
      requests.push(request)
      yield { type: 'text-delta', text: 'ok' }
      yield { type: 'done', finishReason: 'stop' }
    },
  })
  const harness = await createHarness({ cwd, home, llmFactory: factory })
  harness.agent.send({ content: 'hi' })
  await harness.agent.whenIdle()
  const system = requests[0]?.messages[0]
  assert.equal(system?.role, 'system')
  assert.match(textOf(system?.content), /PROJECT RULE: use tabs/)
  await harness.dispose()
})
test('9) <home>/skills 下的技能可被 skill_load 加载', async () => {
  const { cwd, home } = await dirs()
  await mkdir(join(home, 'skills', 'demo'), { recursive: true })
  await writeFile(join(home, 'skills', 'demo', 'SKILL.md'), '# Demo\n\nDemo body.\n', 'utf8')
  const harness = await createHarness({ cwd, home, llmFactory: say('ok') })
  const listed = await harness.ctx.tools.execute([
    { callId: 'c1', name: 'skill_list', arguments: '{}' },
  ])
  assert.match(listed.results[0]?.content ?? '', /demo/)
  const loaded = await harness.ctx.tools.execute([
    { callId: 'c2', name: 'skill_load', arguments: JSON.stringify({ name: 'demo' }) },
  ])
  assert.match(loaded.results[0]?.content ?? '', /Demo body/)
  await harness.dispose()
})
test('11) guard 在只读工具拦截 write_file，read_file 仍可用', async () => {
  const { cwd, home } = await dirs()
  await writeFile(join(cwd, 'a.txt'), 'original', 'utf8')
  const harness = await createHarness({
    cwd,
    home,
    guard: readOnlyToolsPolicy(),
    llmFactory: say('ok'),
  })
  const blocked = await harness.ctx.tools.execute([
    { callId: 'c1', name: 'write_file', arguments: JSON.stringify({ path: 'a.txt', content: 'changed' }) },
  ])
  assert.equal(blocked.results[0]?.isError, true)
  assert.match(blocked.results[0]?.content ?? '', /blocked by policy/)
  assert.equal(await readFile(join(cwd, 'a.txt'), 'utf8'), 'original')

  const allowed = await harness.ctx.tools.execute([
    { callId: 'c2', name: 'read_file', arguments: JSON.stringify({ path: 'a.txt' }) },
  ])
  assert.equal(allowed.results[0]?.isError, false)
  assert.equal(allowed.results[0]?.content, 'original')
  await harness.dispose()
})
test('12) 时间与实时状态只注入当前请求，系统前缀稳定且能按快照回放', async () => {
  const { cwd, home } = await dirs()
  const requests: ChatRequest[] = []
  const factory: ProviderFactory = () => ({
    async *stream(request) {
      requests.push(request)
      yield { type: 'text-delta', text: 'ok' }
      yield { type: 'done', finishReason: 'stop' }
    },
  })
  const harness = await createHarness({ cwd, home, llmFactory: factory })
  try {
    await writeFile(join(cwd, 'context.txt'), 'hello', 'utf8')
    for (const content of ['hi', 'next']) {
      if (content === 'next') {
        const read = await harness.ctx.tools.execute([
          { callId: 'read-context', name: 'read_file', arguments: JSON.stringify({ path: 'context.txt' }) },
        ])
        assert.equal(read.results[0]?.isError, false)
      }
      harness.agent.send({ content })
      await harness.agent.whenIdle()
    }
    assert.equal(requests.length, 2)
    const first = requests[0]!.messages
    const second = requests[1]!.messages
    const system = textOf(first[0]?.content)
    assert.doesNotMatch(system, /Current time:|1 个文件/)
    assert.match(system, /Time zone:/)
    assert.ok(system.includes(`Working directory: ${cwd}`))
    assert.match(system, /Platform:/)
    assert.match(system, /<present>/)
    assert.deepEqual(first[0], second[0])
    assert.deepEqual(first.map((message) => message.role), ['system', 'user', 'user'])
    assert.deepEqual(second.map((message) => message.role), ['system', 'user', 'assistant', 'user', 'user'])
    assert.deepEqual(second.slice(1, 3), [first[2], { role: 'assistant', content: 'ok' }])
    assert.equal(first.at(-1)?.content, 'hi')
    assert.equal(second.at(-1)?.content, 'next')
    assert.match(textOf(first.at(-2)?.content), /present files: 没有内容/)
    assert.match(textOf(second.at(-2)?.content), /present files: 有内容（1 个文件）/)
    const replayed = replayRequests(harness.record.events())
    assert.deepEqual(replayed.map((step) => step.request), requests)
    assert.deepEqual(replayed[0]!.snapshot.context.sections, replayed[1]!.snapshot.context.sections)
    for (const [index, step] of replayed.entries()) {
      const context = requests[index]!.messages.at(-2)!.content
      assert.match(textOf(context), /^\[Harness context\]\nCurrent time: .+/)
      assert.deepEqual(step.snapshot.injected, [context])
    }
    assert.deepEqual(harness.record.deriveMessages().map((message) => message.content), ['hi', 'ok', 'next', 'ok'])
  } finally {
    await harness.dispose()
  }
})
test('13) 没有显式标题时用首条消息自动命名', async () => {
  const { cwd, home } = await dirs()
  const harness = await createHarness({ cwd, home, llmFactory: say('ok') })
  harness.agent.send({ content: 'Explain the build pipeline' })
  await harness.agent.whenIdle()
  await harness.dispose()
  const sessions = await listSessions(home)
  assert.equal(sessions[0]?.title, 'Explain the build pipeline')
})
test('18) agent 域工具带 agent scope，全局层看不到', async () => {
  const { cwd, home } = await dirs()
  const harness = await createHarness({ cwd, home, llmFactory: say('ok') })
  const agentScope = harness.agent.agent.scope
  harness.ctx.tools.declare({
    name: 'agent_local',
    description: 'local',
    parameters: { type: 'object', properties: {} },
    execute: () => ({ content: 'ok' }),
  }, { scope: agentScope })
  // 无域查询只看全局层：agent 域里的工具不外泄。
  assert.equal(harness.ctx.tools.schemas().some((tool) => tool.name === 'agent_local'), false)
  // 用 agent 自己的域解析时能看到它。
  assert.equal(harness.ctx.tools.schemas(undefined, agentScope).some((tool) => tool.name === 'agent_local'), true)
  await harness.dispose()
})
test('19) harness 根域工具被 agent 域继承', async () => {
  const { cwd, home } = await dirs()
  const harness = await createHarness({ cwd, home, llmFactory: say('ok') })
  // agent 域嵌在 harness 根域下，域链的末项就是根域。
  const harnessScope = chainOf(harness.agent.agent.scope).at(-1)!
  harness.ctx.tools.declare({
    name: 'root_tool',
    description: 'root',
    parameters: { type: 'object', properties: {} },
    execute: () => ({ content: 'ok' }),
  }, { scope: harnessScope })
  assert.equal(harness.ctx.tools.schemas(undefined, harnessScope).some((tool) => tool.name === 'root_tool'), true)
  assert.equal(
    harness.ctx.tools.schemas(undefined, harness.agent.agent.scope).some((tool) => tool.name === 'root_tool'),
    true,
  )
  await harness.dispose()
})
test('20) delegate 工具启动本地子 agent 并返回结果', async () => {
  const { cwd, home } = await dirs()
  const harness = await createHarness({ cwd, home, llmFactory: say('child answer') })
  const execution = await harness.ctx.tools.execute(
    [{ callId: 'c1', name: 'delegate', arguments: JSON.stringify({ prompt: 'do it' }) }],
    { agent: harness.agent.agent },
  )
  assert.equal(execution.results[0]?.isError, false)
  assert.match(execution.results[0]?.content ?? '', /child answer/)
  assert.equal(harness.ctx.agents.list().length, 1)
  await harness.dispose()
})
test('21) 子 agent 拥有独立工具域，并继承父域工具', async () => {
  const { cwd, home } = await dirs()
  const harness = await createHarness({ cwd, home, llmFactory: say('child') })
  const activation = await harness.ctx.subagents.startActivation({
    parent: harness.agent.agent,
    prompt: 'run',
  })
  const child = harness.ctx.agents.get(activation.childId)!
  const parentScope = harness.agent.agent.scope
  // 父域声明的工具沿域链继承到子域。
  harness.ctx.tools.declare({
    name: 'parent_only',
    description: 'parent',
    parameters: { type: 'object', properties: {} },
    execute: () => ({ content: 'ok' }),
  }, { scope: parentScope })
  // 子域自己声明的工具只在子域可见。
  harness.ctx.tools.declare({
    name: 'child_only',
    description: 'child',
    parameters: { type: 'object', properties: {} },
    execute: () => ({ content: 'ok' }),
  }, { scope: child.scope })
  assert.equal(harness.ctx.tools.schemas(undefined, parentScope).some((tool) => tool.name === 'child_only'), false)
  assert.equal(harness.ctx.tools.schemas(undefined, child.scope).some((tool) => tool.name === 'child_only'), true)
  assert.equal(harness.ctx.tools.schemas(undefined, child.scope).some((tool) => tool.name === 'parent_only'), true)
  await activation.result
  await activation.dispose()
  await harness.dispose()
})
test('22) delegate 可覆盖子 agent 模型', async () => {
  const { cwd, home } = await dirs()
  const models: string[] = []
  const factory: ProviderFactory = (route) => ({
    async *stream() {
      models.push(route.model)
      yield { type: 'text-delta', text: 'ok' }
      yield { type: 'done', finishReason: 'stop' }
    },
  })
  const harness = await createHarness({ cwd, home, llmFactory: factory })
  const execution = await harness.ctx.tools.execute(
    [{ callId: 'c1', name: 'delegate', arguments: JSON.stringify({ prompt: 'x', model: 'child-model' }) }],
    { agent: harness.agent.agent },
  )
  assert.equal(execution.results[0]?.isError, false)
  assert.ok(models.includes('child-model'))
  await harness.dispose()
})
test('23) team 并行启动两个子 agent', async () => {
  const { cwd, home } = await dirs()
  const harness = await createHarness({ cwd, home, llmFactory: say('team-ok') })
  const execution = await harness.ctx.tools.execute(
    [{ callId: 'c1', name: 'team', arguments: JSON.stringify({ tasks: [{ prompt: 'a' }, { prompt: 'b' }] }) }],
    { agent: harness.agent.agent },
  )
  assert.equal(execution.results[0]?.isError, false)
  assert.match(execution.results[0]?.content ?? '', /\[1\] team-ok[\s\S]*\[2\] team-ok/)
  assert.equal(harness.ctx.agents.list().length, 1)
  await harness.dispose()
})

test('25) subagent 子会话持久化到 sessions', async () => {
  const { cwd, home } = await dirs()
  const harness = await createHarness({ cwd, home, llmFactory: say('kid') })
  const execution = await harness.ctx.tools.execute(
    [{ callId: 'c1', name: 'delegate', arguments: JSON.stringify({ prompt: 'do it', label: 'kid-task' }) }],
    { agent: harness.agent.agent },
  )
  assert.equal(execution.results[0]?.isError, false)
  const sessions = await listSessions(home)
  assert.ok(sessions.some((session) => session.title === 'subagent kid-task'))
  await harness.dispose()
})
test('26) team 的 maxDepth 限制生效', async () => {
  const { cwd, home } = await dirs()
  const harness = await createHarness({ cwd, home, llmFactory: say('ok') })
  const execution = await harness.ctx.tools.execute(
    [{ callId: 'c1', name: 'team', arguments: JSON.stringify({ tasks: [{ prompt: 'a' }], maxDepth: 0 }) }],
    { agent: harness.agent.agent },
  )
  assert.equal(execution.results[0]?.isError, true)
  assert.match(execution.results[0]?.content ?? '', /depth/i)
  await harness.dispose()
})

test('28) 子会话记录父会话 id', async () => {
  const { cwd, home } = await dirs()
  const harness = await createHarness({ cwd, home, llmFactory: say('kid') })
  await harness.ctx.tools.execute(
    [{ callId: 'c1', name: 'delegate', arguments: JSON.stringify({ prompt: 'do it', label: 'kid' }) }],
    { agent: harness.agent.agent },
  )
  const sessions = await listSessions(home)
  const child = sessions.find((session) => session.title === 'subagent kid')
  assert.equal(child?.parent, harness.sessionId)
  await harness.dispose()
})
test('30) subagent_start/send/stop 支持多轮子 agent', async () => {
  const { cwd, home } = await dirs()
  const harness = await createHarness({ cwd, home, llmFactory: say('turn') })
  const start = await harness.ctx.tools.execute(
    [{ callId: 'c1', name: 'subagent_start', arguments: JSON.stringify({ prompt: 'one' }) }],
    { agent: harness.agent.agent },
  )
  const childId = /childId=(\S+)/.exec(start.results[0]?.content ?? '')?.[1]
  assert.ok(childId)
  const sent = await harness.ctx.tools.execute(
    [{ callId: 'c2', name: 'subagent_send', arguments: JSON.stringify({ childId, content: 'two' }) }],
    { agent: harness.agent.agent },
  )
  assert.equal(sent.results[0]?.isError, false)
  assert.match(sent.results[0]?.content ?? '', /turn/)
  const stopped = await harness.ctx.tools.execute(
    [{ callId: 'c3', name: 'subagent_stop', arguments: JSON.stringify({ childId }) }],
    { agent: harness.agent.agent },
  )
  assert.match(stopped.results[0]?.content ?? '', /stopped/)
  assert.equal(harness.ctx.agents.list().length, 1)
  await harness.dispose()
})
test('32) subagents.list/stop 控制活跃子 agent', async () => {
  const { cwd, home } = await dirs()
  const harness = await createHarness({ cwd, home, llmFactory: say('ok') })
  const start = await harness.ctx.tools.execute(
    [{ callId: 'c1', name: 'subagent_start', arguments: JSON.stringify({ prompt: 'x' }) }],
    { agent: harness.agent.agent },
  )
  const childId = /childId=(\S+)/.exec(start.results[0]?.content ?? '')?.[1]
  assert.equal(harness.ctx.subagents.list().length, 1)
  assert.equal(await harness.ctx.subagents.stop(childId!), true)
  assert.equal(harness.ctx.subagents.list().length, 0)
  await harness.dispose()
})
test('37) team dependsOn 分波次执行', async () => {
  const { cwd, home } = await dirs()
  const echo: ProviderFactory = () => ({
    async *stream(request) {
      yield { type: 'text-delta', text: textOf(request.messages.at(-1)?.content) }
      yield { type: 'done', finishReason: 'stop' }
    },
  })
  const harness = await createHarness({ cwd, home, llmFactory: echo })
  const execution = await harness.ctx.tools.execute(
    [{
      callId: 'c1',
      name: 'team',
      arguments: JSON.stringify({
        tasks: [
          { id: 'a', prompt: 'one' },
          { id: 'b', prompt: 'two', dependsOn: ['a'] },
        ],
      }),
    }],
    { agent: harness.agent.agent },
  )
  assert.equal(execution.results[0]?.isError, false)
  assert.match(execution.results[0]?.content ?? '', /\[a\] one/)
  await harness.dispose()
})

test('38) team 拒绝依赖环', async () => {
  const { cwd, home } = await dirs()
  const harness = await createHarness({ cwd, home, llmFactory: say('ok') })
  const execution = await harness.ctx.tools.execute(
    [{
      callId: 'c1',
      name: 'team',
      arguments: JSON.stringify({
        tasks: [
          { id: 'a', prompt: 'one', dependsOn: ['b'] },
          { id: 'b', prompt: 'two', dependsOn: ['a'] },
        ],
      }),
    }],
    { agent: harness.agent.agent },
  )
  assert.equal(execution.results[0]?.isError, true)
  assert.match(execution.results[0]?.content ?? '', /cycle/)
  await harness.dispose()
})
test('37) workflow 工具：审批后脚本用真实 subagent 返回值', async () => {
  const { cwd, home } = await dirs()
  const harness = await createHarness({
    cwd,
    home,
    approve: async () => true,
    llmFactory: say('child-ok'),
  })
  try {
    const execution = await harness.ctx.tools.execute(
      [{
        callId: 'c1',
        name: 'workflow',
        arguments: JSON.stringify({ script: "phase('run'); return await agent('do it', { label: 'kid' })" }),
      }],
      { agent: harness.agent.agent },
    )
    const result = execution.results[0]!
    assert.equal(result.isError, false)
    const payload = JSON.parse(result.content) as {
      ok: boolean
      result: string
      agentsStarted: number
      phases: Array<{ name: string }>
      agents: Array<{ label?: string; result?: string }>
    }
    assert.equal(payload.ok, true)
    assert.equal(payload.result, 'child-ok')
    assert.equal(payload.agentsStarted, 1)
    assert.deepEqual(payload.phases.map((phase) => phase.name), ['run'])
    assert.equal(payload.agents[0]?.label, 'kid')
    assert.equal(payload.agents[0]?.result, 'child-ok')
  } finally {
    await harness.dispose()
  }
})

test('38) workflow 工具：审批拒绝时零执行', async () => {
  const { cwd, home } = await dirs()
  const harness = await createHarness({
    cwd,
    home,
    approve: async () => false,
    llmFactory: say('should-not-run'),
  })
  try {
    const execution = await harness.ctx.tools.execute(
      [{ callId: 'c1', name: 'workflow', arguments: JSON.stringify({ script: 'return 1' }) }],
      { agent: harness.agent.agent },
    )
    assert.equal(execution.results[0]?.isError, true)
    assert.match(execution.results[0]?.content ?? '', /rejected/)
  } finally {
    await harness.dispose()
  }
})

test('39) sandboxDeny 对 run_command 与 job_start 同向', async () => {
  const { cwd, home } = await dirs()
  const harness = await createHarness({
    cwd,
    home,
    sandboxDeny: ['blocked'],
    approve: async () => true,
    llmFactory: say('ok'),
  })
  try {
    const shell = await harness.ctx.tools.execute([
      { callId: 'c1', name: 'run_command', arguments: JSON.stringify({ command: 'echo blocked' }) },
    ])
    assert.equal(shell.results[0]?.isError, true)
    assert.match(shell.results[0]?.content ?? '', /sandbox denied/)
    // 修复前 job_start 不经过 sandbox：同一条被拒命令会在后台跑起来。
    const job = await harness.ctx.tools.execute([
      { callId: 'c2', name: 'job_start', arguments: JSON.stringify({ command: 'echo blocked' }) },
    ])
    assert.equal(job.results[0]?.isError, true)
    assert.match(job.results[0]?.content ?? '', /sandbox denied/)
    // 同一条门也放行合法命令，证明不是一律拒绝。
    const allowed = await harness.ctx.tools.execute([
      { callId: 'c3', name: 'job_start', arguments: JSON.stringify({ command: 'echo fine' }) },
    ])
    assert.equal(allowed.results[0]?.isError, false)
  } finally {
    await harness.dispose()
  }
})
