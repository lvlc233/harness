/**
 * base 组装的契约测试：一轮对话、文件工具、持久化恢复与继续对话。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHarness } from '../src/index.ts'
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
test('5) maxHistoryChars 让旧历史在请求前被压缩', async () => {
  const { cwd, home } = await dirs()
  const requests: ChatRequest[] = []
  const factory: ProviderFactory = () => ({
    async *stream(request) {
      requests.push(request)
      yield { type: 'text-delta', text: 'ok' }
      yield { type: 'done', finishReason: 'stop' }
    },
  })
  const harness = await createHarness({ cwd, home, maxHistoryChars: 50, llmFactory: factory })
  for (let index = 0; index < 12; index += 1) {
    harness.agent.send({ content: `message number ${index}` })
    await harness.agent.whenIdle()
  }
  const last = requests.at(-1)!
  assert.ok(last.messages.some((message) => (
    message.role === 'user' && textOf(message.content).startsWith('[Earlier conversation omitted:')
  )))
  await harness.dispose()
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
test('10) preset 替换默认 system prompt，缺失时报错', async () => {
  const { cwd, home } = await dirs()
  await mkdir(join(home, 'presets'), { recursive: true })
  await writeFile(join(home, 'presets', 'coder.md'), 'PRESET: answer PONG.', 'utf8')
  const requests: ChatRequest[] = []
  const factory: ProviderFactory = () => ({
    async *stream(request) {
      requests.push(request)
      yield { type: 'text-delta', text: 'ok' }
      yield { type: 'done', finishReason: 'stop' }
    },
  })
  const harness = await createHarness({ cwd, home, preset: 'coder', llmFactory: factory })
  harness.agent.send({ content: 'hi' })
  await harness.agent.whenIdle()
  const system = requests[0]?.messages[0]
  assert.match(textOf(system?.content), /PRESET: answer PONG/)
  assert.doesNotMatch(textOf(system?.content), /You are a coding agent/)
  await harness.dispose()

  await assert.rejects(() => createHarness({ cwd, home, preset: 'missing', llmFactory: factory }), /not found/)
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
test('12) system prompt 包含环境信息', async () => {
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
  harness.agent.send({ content: 'hi' })
  await harness.agent.whenIdle()
  const system = textOf(requests[0]?.messages[0]?.content)
  assert.match(system, /Current time:/)
  assert.match(system, new RegExp(`Working directory: ${cwd.replace(/\\/g, '\\\\')}`))
  await harness.dispose()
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
test('14) preset 作为 agent 模式：限制工具、只读并覆盖模型', async () => {
  const { cwd, home } = await dirs()
  await mkdir(join(home, 'presets'), { recursive: true })
  await writeFile(join(home, 'presets', 'locked.md'), `---
model: mode-model
readOnlyTools: true
maxSteps: 2
tools:
  allow: [read_file]
---
You are a locked mode.
`, 'utf8')
  await writeFile(join(cwd, 'a.txt'), 'original', 'utf8')
  const requests: ChatRequest[] = []
  const factory: ProviderFactory = () => ({
    async *stream(request) {
      requests.push(request)
      yield { type: 'text-delta', text: 'ok' }
      yield { type: 'done', finishReason: 'stop' }
    },
  })
  const harness = await createHarness({ cwd, home, preset: 'locked', llmFactory: factory })

  const blocked = await harness.ctx.tools.execute([
    { callId: 'c1', name: 'write_file', arguments: JSON.stringify({ path: 'a.txt', content: 'changed' }) },
  ])
  assert.equal(blocked.results[0]?.isError, true)
  const allowed = await harness.ctx.tools.execute([
    { callId: 'c2', name: 'read_file', arguments: JSON.stringify({ path: 'a.txt' }) },
  ])
  assert.equal(allowed.results[0]?.content, 'original')

  harness.agent.send({ content: 'hi' })
  await harness.agent.whenIdle()
  assert.equal(requests[0]?.route.model, 'mode-model')
  assert.deepEqual(requests[0]?.tools?.map((tool) => tool.name), ['read_file'])
  await harness.dispose()
  const sessions = await listSessions(home)
  assert.equal(sessions.find((session) => session.id === harness.sessionId)?.preset, 'locked')
})
test('15) preset 的 approval 规则优先于宿主 approve 回调', async () => {
  const { cwd, home } = await dirs()
  await mkdir(join(home, 'presets'), { recursive: true })
  await writeFile(join(home, 'presets', 'guarded.md'), `---
approval:
  deny: ["^echo "]
---
You are guarded.
`, 'utf8')
  const harness = await createHarness({
    cwd,
    home,
    preset: 'guarded',
    approve: async () => true,
    llmFactory: say('ok'),
  })
  const result = await harness.ctx.tools.execute([
    { callId: 'c1', name: 'run_command', arguments: JSON.stringify({ command: 'echo SHOULD_NOT_RUN' }) },
  ])
  assert.equal(result.results[0]?.isError, true)
  assert.match(result.results[0]?.content ?? '', /command rejected/)
  await harness.dispose()
})
test('16) retries 在首个事件前重试 provider', async () => {
  const { cwd, home } = await dirs()
  let calls = 0
  const factory: ProviderFactory = () => ({
    async *stream() {
      calls += 1
      if (calls === 1) throw new Error('transient')
      yield { type: 'text-delta', text: 'recovered' }
      yield { type: 'done', finishReason: 'stop' }
    },
  })
  const harness = await createHarness({ cwd, home, llmFactory: factory, retries: 1 })
  harness.agent.send({ content: 'hi' })
  await harness.agent.whenIdle()
  assert.equal(calls, 2)
  assert.match(harness.record.deriveMessages().at(-1)?.content ?? '', /recovered/)
  await harness.dispose()
})
test('17) resume 自动恢复会话创建时的模式', async () => {
  const { cwd, home } = await dirs()
  await mkdir(join(home, 'presets'), { recursive: true })
  await writeFile(join(home, 'presets', 'locked.md'), `---
readOnlyTools: true
tools:
  allow: [read_file]
---
You are a locked mode.
`, 'utf8')
  const first = await createHarness({ cwd, home, preset: 'locked', llmFactory: say('ok') })
  await first.dispose()

  const requests: ChatRequest[] = []
  const capture: ProviderFactory = () => ({
    async *stream(request) {
      requests.push(request)
      yield { type: 'text-delta', text: 'resumed' }
      yield { type: 'done', finishReason: 'stop' }
    },
  })
  const second = await createHarness({ cwd, home, resume: true, llmFactory: capture })
  second.agent.send({ content: 'hi' })
  await second.agent.whenIdle()
  assert.match(textOf(requests[0]?.messages[0]?.content), /locked mode/)
  assert.deepEqual(requests[0]?.tools?.map((tool) => tool.name), ['read_file'])
  await second.dispose()
})
test('18) agent.ctx.scopedTools 自动带 agent scope', async () => {
  const { cwd, home } = await dirs()
  const harness = await createHarness({ cwd, home, llmFactory: say('ok') })
  harness.agent.agent.scopedTools!.declare({
    name: 'agent_local',
    description: 'local',
    parameters: { type: 'object', properties: {} },
    execute: () => ({ content: 'ok' }),
  })
  assert.equal(harness.ctx.scopes.has('agent:' + String(harness.agent.agent.id)), true)
  assert.equal(harness.ctx.tools.schemas().some((tool) => tool.name === 'agent_local'), false)
  assert.equal(
    harness.ctx.tools.schemas(undefined, 'agent:' + String(harness.agent.agent.id)).some((tool) => tool.name === 'agent_local'),
    true,
  )
  await harness.dispose()
})
test('19) root scope 工具被 agent scope 继承', async () => {
  const { cwd, home } = await dirs()
  const harness = await createHarness({ cwd, home, llmFactory: say('ok') })
  const rootKey = harness.ctx.scopes.root().key
  harness.ctx.tools.declare({
    name: 'root_tool',
    description: 'root',
    parameters: { type: 'object', properties: {} },
    execute: () => ({ content: 'ok' }),
  }, { scope: rootKey })
  const agentKey = 'agent:' + String(harness.agent.agent.id)
  assert.equal(harness.ctx.tools.schemas(undefined, agentKey).some((tool) => tool.name === 'root_tool'), false)
  assert.equal(
    harness.ctx.tools.schemas(undefined, [rootKey, agentKey]).some((tool) => tool.name === 'root_tool'),
    true,
  )
  assert.equal(harness.agent.agent.scopedTools!.schemas().some((tool) => tool.name === 'root_tool'), true)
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
test('21) 子 agent 拥有独立 scopedTools', async () => {
  const { cwd, home } = await dirs()
  const harness = await createHarness({ cwd, home, llmFactory: say('child') })
  const activation = await harness.ctx.subagents.startActivation({
    parent: harness.agent.agent,
    prompt: 'run',
  })
  const child = harness.ctx.agents.get(activation.childId)!
  child.scopedTools!.declare({
    name: 'child_only',
    description: 'child',
    parameters: { type: 'object', properties: {} },
    execute: () => ({ content: 'ok' }),
  })
  assert.equal(harness.agent.agent.scopedTools!.schemas().some((tool) => tool.name === 'child_only'), false)
  assert.equal(child.scopedTools!.schemas().some((tool) => tool.name === 'child_only'), true)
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

test('24) workflow_steps 串行执行步骤', async () => {
  const { cwd, home } = await dirs()
  const harness = await createHarness({ cwd, home, llmFactory: say('step-ok') })
  const execution = await harness.ctx.tools.execute(
    [{ callId: 'c1', name: 'workflow_steps', arguments: JSON.stringify({ steps: ['one', 'two'] }) }],
    { agent: harness.agent.agent },
  )
  assert.equal(execution.results[0]?.isError, false)
  assert.match(execution.results[0]?.content ?? '', /\[1\] step-ok[\s\S]*\[2\] step-ok/)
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

test('27) workflow_steps carry 把上一步结果带进下一步', async () => {
  const { cwd, home } = await dirs()
  const echo: ProviderFactory = () => ({
    async *stream(request) {
      const last = request.messages.at(-1)
      yield { type: 'text-delta', text: textOf(last?.content) }
      yield { type: 'done', finishReason: 'stop' }
    },
  })
  const harness = await createHarness({ cwd, home, llmFactory: echo })
  const execution = await harness.ctx.tools.execute(
    [{ callId: 'c1', name: 'workflow_steps', arguments: JSON.stringify({ steps: ['one', 'two'], carry: true }) }],
    { agent: harness.agent.agent },
  )
  assert.equal(execution.results[0]?.isError, false)
  assert.match(execution.results[0]?.content ?? '', /Previous result:\s*one/)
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
test('29) delegate preset 影响子 agent 的 prompt、模型与工具', async () => {
  const { cwd, home } = await dirs()
  await mkdir(join(home, 'presets'), { recursive: true })
  await writeFile(join(home, 'presets', 'child.md'), `---
model: child-preset-model
readOnlyTools: true
tools:
  deny: [run_command]
  fallback: allow
---
You are CHILD PRESET.
`, 'utf8')
  const requests: ChatRequest[] = []
  const models: string[] = []
  const factory: ProviderFactory = (route) => ({
    async *stream(request) {
      models.push(route.model)
      requests.push(request)
      yield { type: 'text-delta', text: 'ok' }
      yield { type: 'done', finishReason: 'stop' }
    },
  })
  const harness = await createHarness({ cwd, home, llmFactory: factory })
  const execution = await harness.ctx.tools.execute(
    [{ callId: 'c1', name: 'delegate', arguments: JSON.stringify({ prompt: 'x', preset: 'child' }) }],
    { agent: harness.agent.agent },
  )
  assert.equal(execution.results[0]?.isError, false)
  assert.match(textOf(requests[0]?.messages[0]?.content), /CHILD PRESET/)
  assert.ok(models.includes('child-preset-model'))
  assert.ok(!requests[0]?.tools?.some((tool) => tool.name === 'run_command'))
  assert.ok(requests[0]?.tools?.some((tool) => tool.name === 'read_file'))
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
test('31) 子 agent 使用 preset 审批规则', async () => {
  const { cwd, home } = await dirs()
  await mkdir(join(home, 'presets'), { recursive: true })
  await writeFile(join(home, 'presets', 'guarded.md'), `---
approval:
  allow: ["^echo ok"]
  deny: ["^blocked"]
---
Guarded child.
`, 'utf8')
  const harness = await createHarness({ cwd, home, llmFactory: say('ok') })
  const start = await harness.ctx.tools.execute(
    [{ callId: 'c1', name: 'subagent_start', arguments: JSON.stringify({ prompt: 'x', preset: 'guarded' }) }],
    { agent: harness.agent.agent },
  )
  const childId = /childId=(\S+)/.exec(start.results[0]?.content ?? '')?.[1]
  const child = harness.ctx.agents.list().find((agent) => String(agent.id) === childId)
  assert.equal(harness.ctx.subagents.list()[0]?.preset, 'guarded')
  assert.ok(child?.scopedApproval)
  assert.equal(await child!.scopedApproval!.decide({ kind: 'command', command: 'echo ok', cwd: '' }), true)
  assert.equal(await child!.scopedApproval!.decide({ kind: 'command', command: 'blocked', cwd: '' }), false)
  const rejected = await harness.ctx.tools.execute(
    [{ callId: 'r1', name: 'run_command', arguments: JSON.stringify({ command: 'blocked' }) }],
    { agent: child },
  )
  assert.equal(rejected.results[0]?.isError, true)
  assert.match(rejected.results[0]?.content ?? '', /command rejected/)
  await harness.ctx.tools.execute(
    [{ callId: 'c2', name: 'subagent_stop', arguments: JSON.stringify({ childId }) }],
    { agent: harness.agent.agent },
  )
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
test('33) 子 agent 使用 preset sandboxDeny', async () => {
  const { cwd, home } = await dirs()
  await mkdir(join(home, 'presets'), { recursive: true })
  await writeFile(join(home, 'presets', 'sandboxed.md'), `---
sandboxDeny: ["blocked"]
---
Sandboxed child.
`, 'utf8')
  // 审批先放行，才能测到 sandboxDeny 这一层：默认拒绝审批后，未配置审批的命令
  // 在进入 sandbox 之前就被拒了。
  const harness = await createHarness({ cwd, home, llmFactory: say('ok'), approve: async () => true })
  const start = await harness.ctx.tools.execute(
    [{ callId: 'c1', name: 'subagent_start', arguments: JSON.stringify({ prompt: 'x', preset: 'sandboxed' }) }],
    { agent: harness.agent.agent },
  )
  const childId = /childId=(\S+)/.exec(start.results[0]?.content ?? '')?.[1]
  const child = harness.ctx.agents.list().find((agent) => String(agent.id) === childId)
  const result = await harness.ctx.tools.execute(
    [{ callId: 'c2', name: 'run_command', arguments: JSON.stringify({ command: 'blocked' }) }],
    { agent: child },
  )
  assert.equal(result.results[0]?.isError, true)
  assert.match(result.results[0]?.content ?? '', /sandbox denied/)
  await harness.ctx.subagents.stop(childId!)
  await harness.dispose()
})
test('34) delegate 未指定 preset 时使用默认子 mode', async () => {
  const { cwd, home } = await dirs()
  await mkdir(join(home, 'presets'), { recursive: true })
  await writeFile(join(home, 'presets', 'child.md'), `---
description: child
---
DEFAULT CHILD MODE.
`, 'utf8')
  await writeFile(join(home, 'subagent.json'), JSON.stringify({ defaultPreset: 'child' }), 'utf8')
  const requests: ChatRequest[] = []
  const factory: ProviderFactory = () => ({
    async *stream(request) {
      requests.push(request)
      yield { type: 'text-delta', text: 'ok' }
      yield { type: 'done', finishReason: 'stop' }
    },
  })
  const harness = await createHarness({ cwd, home, llmFactory: factory })
  const execution = await harness.ctx.tools.execute(
    [{ callId: 'c1', name: 'delegate', arguments: JSON.stringify({ prompt: 'x' }) }],
    { agent: harness.agent.agent },
  )
  assert.equal(execution.results[0]?.isError, false)
  assert.match(textOf(requests[0]?.messages[0]?.content), /DEFAULT CHILD MODE/)
  await harness.dispose()
})
test('35) workflow_steps dependsOn 把依赖结果带进下一步', async () => {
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
      name: 'workflow_steps',
      arguments: JSON.stringify({
        steps: [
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

test('36) workflow_steps 拒绝依赖环', async () => {
  const { cwd, home } = await dirs()
  const harness = await createHarness({ cwd, home, llmFactory: say('ok') })
  const execution = await harness.ctx.tools.execute(
    [{
      callId: 'c1',
      name: 'workflow_steps',
      arguments: JSON.stringify({
        steps: [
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
test('39) 子 agent 可使用 windows-low OS sandbox', { skip: process.platform !== 'win32' }, async () => {
  const { cwd, home } = await dirs()
  await mkdir(join(home, 'presets'), { recursive: true })
  await writeFile(join(home, 'presets', 'os.md'), `---
sandbox: windows-low
---
OS child.
`, 'utf8')
  // 这条测的是低完整性 subprocess 能跑通，不是「无审批也能跑」；审批必须显式给。
  const harness = await createHarness({ cwd, home, llmFactory: say('ok'), approve: async () => true })
  const start = await harness.ctx.tools.execute(
    [{ callId: 'c1', name: 'subagent_start', arguments: JSON.stringify({ prompt: 'x', preset: 'os' }) }],
    { agent: harness.agent.agent },
  )
  const childId = /childId=(\S+)/.exec(start.results[0]?.content ?? '')?.[1]
  const child = harness.ctx.agents.list().find((agent) => String(agent.id) === childId)
  const result = await harness.ctx.tools.execute(
    [{ callId: 'c2', name: 'run_command', arguments: JSON.stringify({ command: 'echo low-ok' }) }],
    { agent: child },
  )
  assert.equal(result.results[0]?.isError, false)
  assert.match(result.results[0]?.content ?? '', /low-ok/)
  await harness.ctx.subagents.stop(childId!)
  await harness.dispose()
})
test('40) preset sandboxDeny 对 run_command 与 job_start 同向', async () => {
  const { cwd, home } = await dirs()
  await mkdir(join(home, 'presets'), { recursive: true })
  await writeFile(join(home, 'presets', 'sandboxed-shell.md'), `---
sandboxDeny: ["blocked"]
---
Sandboxed shell/jobs.
`, 'utf8')
  const harness = await createHarness({
    cwd,
    home,
    preset: 'sandboxed-shell',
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
test('41) preset 只禁用 browser provider 时 harness 仍能启动，tool-browser 自动跳过', async () => {
  const home = await mkdtemp(join(tmpdir(), 'harness-preset-browser-'))
  try {
    await mkdir(join(home, 'presets'), { recursive: true })
    await writeFile(join(home, 'presets', 'files-only.md'), `---
description: files only
rows:
  - id: browser
    config:
      enabled: false
---
You are the files-only mode.
`, 'utf8')
    const harness = await createHarness({ cwd: home, home, preset: 'files-only' })
    try {
      const names = harness.ctx.tools.schemas().map((schema) => schema.name)
      assert.equal(names.includes('browser_open'), false)
      assert.equal(names.includes('browser_screenshot'), false)
    } finally {
      await harness.dispose()
    }

    // 默认 provider 在场时两个工具仍在。
    const full = await createHarness({ cwd: home, home })
    try {
      const names = full.ctx.tools.schemas().map((schema) => schema.name)
      assert.equal(names.includes('browser_open'), true)
      assert.equal(names.includes('browser_screenshot'), true)
    } finally {
      await full.dispose()
    }
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})