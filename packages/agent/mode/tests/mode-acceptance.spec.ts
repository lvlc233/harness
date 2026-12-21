import test from 'node:test'
import assert from 'node:assert/strict'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHarness } from '@new-harness/base'
import { formatMode, loadMode, loadModes, parseMode, readModeFile, writeMode } from '@new-harness/mode'
import { readSessionEvents, readSessionMeta } from '@new-harness/session-persistence-jsonl'

interface Workspace {
  home: string
  cwd: string
  dispose(): Promise<void>
}

async function makeWorkspace(prefix: string): Promise<Workspace> {
  const home = await mkdtemp(join(tmpdir(), prefix + 'home-'))
  const cwd = await mkdtemp(join(tmpdir(), prefix + 'cwd-'))
  return {
    home,
    cwd,
    async dispose() {
      await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      await rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    },
  }
}

type ScriptedEvent = Record<string, unknown>

// 脚本 provider：把每次请求记下来，按调用序返回预设事件；不联网、不 mock 加载器。
function scriptedProvider(requests: any[], script: (call: number, request: any) => ScriptedEvent[]): any {
  return () =>
    ({
      async *stream(request: any) {
        requests.push(request)
        for (const event of script(requests.length, request)) {
          yield event
        }
      },
    }) as any
}

async function writeModeFile(home: string, fileName: string, text: string): Promise<string> {
  const dir = join(home, 'modes')
  await mkdir(dir, { recursive: true })
  const file = join(dir, fileName)
  await writeFile(file, text)
  return file
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

function eventsOf(harness: any): any[] {
  return harness.record.events() as any[]
}

test('built-in modes expose the documented capability types and organization', async () => {
  const ws = await makeWorkspace('mode-builtin-')
  try {
    const chat = await loadMode(ws.home, 'chat')
    assert.equal(chat.id, 'chat')
    assert.deepEqual(chat.organization, { kind: 'single' })
    assert.equal(chat.capabilities.model?.required, true)
    assert.equal('tools' in chat.capabilities, false)

    const react = await loadMode(ws.home, 'react')
    assert.deepEqual(react.organization, { kind: 'tool-loop' })
    assert.equal(react.capabilities.model?.required, true)
    assert.equal(react.capabilities.tools?.required, false)

    // 计划是一种模式：它自己翻工作区，但不该有第二个表达同一件事的内置模式。
    const plan = await loadMode(ws.home, 'plan')
    assert.deepEqual(plan.organization, { kind: 'tool-loop' })
    assert.equal(plan.capabilities.model?.required, true)
    assert.match(plan.prompt ?? '', /Do not modify files/)
    await assert.rejects(loadMode(ws.home, 'plan-execute'), /unknown agent mode "plan-execute"/)

    const ids = (await loadModes(ws.home)).map((mode) => mode.id)
    assert.deepEqual([...ids].sort(), ['chat', 'plan', 'react'])

    await assert.rejects(loadMode(ws.home, 'no-such-mode'), /unknown agent mode "no-such-mode"/)
  } finally {
    await ws.dispose()
  }
})

test('writeMode writes a file that readModeFile, loadMode and formatMode read back identically', async () => {
  const ws = await makeWorkspace('mode-write-')
  try {
    const mode = {
      id: 'review',
      description: 'Read-only review loop',
      prompt: 'Review the diff and report findings. Do not edit files.',
      capabilities: { model: { required: true }, tools: { required: false } },
      organization: { kind: 'tool-loop' },
    }
    await writeMode(ws.home, mode as any)

    const file = join(ws.home, 'modes', 'review.md')
    const raw = await readFile(file, 'utf8')
    assert.match(raw, /^---\nid: review\n/)
    assert.match(raw, /Review the diff and report findings\. Do not edit files\.\n$/)

    const fromFile = await readModeFile(file)
    const fromHome = await loadMode(ws.home, 'review')
    assert.deepEqual(fromFile, fromHome)
    assert.deepEqual(fromFile.capabilities, mode.capabilities)
    assert.deepEqual(fromFile.organization, mode.organization)
    assert.equal(formatMode(fromFile), raw)

    const listed = (await loadModes(ws.home)).find((candidate) => candidate.id === 'review')
    assert.ok(listed, 'written mode must show up in loadModes()')

    await assert.rejects(
      writeMode(ws.home, { ...mode, id: 'bad-write', skeleton: {} } as any),
      /unknown field "skeleton"/,
    )
    assert.equal(await exists(join(ws.home, 'modes', 'bad-write.md')), false, 'rejected write must not leave a file')
  } finally {
    await ws.dispose()
  }
})

test('mode files reject legacy fields, unknown capabilities/organizations, bad sequences and id mismatch', async () => {
  const ws = await makeWorkspace('mode-invalid-')
  try {
    const legacyFields = ['skeleton', 'nodes', 'model', 'tools', 'provider']
    for (const field of legacyFields) {
      await writeModeFile(ws.home, 'legacy.md', `---\nid: legacy\n${field}: x\n---\nbody\n`)
      await assert.rejects(loadMode(ws.home, 'legacy'), new RegExp(`unknown field "${field}"`), field)
    }

    await writeModeFile(
      ws.home,
      'legacy.md',
      '---\nid: legacy\ncapabilities:\n  teleport:\n    required: true\n---\nbody\n',
    )
    await assert.rejects(loadMode(ws.home, 'legacy'), /unknown capability "teleport"/)

    await writeModeFile(
      ws.home,
      'legacy.md',
      '---\nid: legacy\ncapabilities:\n  model:\n    required: true\norganization: graph\n---\nbody\n',
    )
    await assert.rejects(loadMode(ws.home, 'legacy'), /organization must be "single", "tool-loop"/)

    await writeModeFile(
      ws.home,
      'legacy.md',
      '---\nid: legacy\ncapabilities:\n  model:\n    required: true\norganization:\n  kind: sequence\n  phases: []\n---\nbody\n',
    )
    await assert.rejects(loadMode(ws.home, 'legacy'), /at least one phase/)

    // 循环阶段：sequence 内再嵌 sequence（只有 single / tool-loop 可组合）。
    await writeModeFile(
      ws.home,
      'legacy.md',
      '---\nid: legacy\ncapabilities:\n  model:\n    required: true\norganization:\n  kind: sequence\n  phases:\n    - id: plan\n      organization:\n        kind: sequence\n        phases:\n          - id: inner\n            organization: single\n---\nbody\n',
    )
    await assert.rejects(loadMode(ws.home, 'legacy'), /organization must be "single", "tool-loop"/)

    await writeModeFile(
      ws.home,
      'legacy.md',
      '---\nid: legacy\ncapabilities:\n  model:\n    required: true\norganization:\n  kind: sequence\n  phases:\n    - id: plan\n      organization: single\n    - id: plan\n      organization: tool-loop\n---\nbody\n',
    )
    await assert.rejects(loadMode(ws.home, 'legacy'), /duplicate phase id "plan"/)

    // id 必须与文件名一致。
    await writeModeFile(
      ws.home,
      'mismatch.md',
      '---\nid: other\ndescription: x\ncapabilities:\n  model:\n    required: true\norganization: single\n---\nbody\n',
    )
    await assert.rejects(loadMode(ws.home, 'mismatch'), /mode id "other" must match the file name "mismatch"/)

    // prompt 属于正文，不能出现在 front matter。
    await writeModeFile(
      ws.home,
      'legacy.md',
      '---\nid: legacy\ncapabilities:\n  model:\n    required: true\norganization: single\nprompt: nope\n---\nbody\n',
    )
    await assert.rejects(loadMode(ws.home, 'legacy'), /prompt belongs in the body/)

    // parseMode 是纯函数入口，同一份文本走它也是同样的拒绝。
    await assert.rejects(
      async () => parseMode('---\nid: x\nskeleton: {}\n---\nbody\n', 'inline.md'),
      /unknown field "skeleton"/,
    )
  } finally {
    await ws.dispose()
  }
})

test('chat mode is single: one model call, no tool schema, no tool loop', async () => {
  const ws = await makeWorkspace('mode-chat-')
  const requests: any[] = []
  let harness: any
  try {
    harness = await createHarness({
      home: ws.home,
      cwd: ws.cwd,
      mode: 'chat',
      llmFactory: scriptedProvider(requests, () => [
        { type: 'text-delta', text: 'hello from chat' },
        { type: 'done', finishReason: 'stop' },
      ]),
    })
    harness.agent.send({ content: 'hi' })
    await harness.agent.whenIdle()

    assert.equal(requests.length, 1)
    assert.equal(requests[0].tools, undefined, 'single organization must advertise no tool schemas')
    assert.deepEqual(
      requests[0].messages.map((message: any) => message.role),
      ['system', 'user', 'user'],
    )
    assert.match(requests[0].messages[1].content, /^\[Harness context\]\n/)
    assert.equal(requests[0].messages[2].content, 'hi')

    const events = eventsOf(harness)
    assert.equal(events.filter((event) => event.type === 'assistant/message').length, 1)
    assert.equal(events.some((event) => event.type === 'tool/result'), false)
    const header = events.find((event) => event.type === 'request/header')
    assert.ok(header)
    assert.equal('tools' in header.data, false, 'chat request/header records no tool surface')
    assert.equal(events.find((event) => event.type === 'turn/end')?.data.outcome, 'completed')

    // 等待持久化队列落盘后再读文件：whenIdle 只表示 agent 空闲，不保证最后一次 append 已 flush。
    await (harness as any).ctx.sessionPersistence.flush()
    const meta = (await readSessionMeta(ws.home, harness.sessionId)) as any
    assert.equal(meta.mode, 'chat')
    const onDisk = await readSessionEvents(ws.home, harness.sessionId)
    assert.deepEqual(
      onDisk.map((event: any) => event.type),
      events.map((event: any) => event.type),
      'persisted events must match the live record',
    )
  } finally {
    if (harness) await harness.dispose()
    await ws.dispose()
  }
})

test('chat mode fails closed when the model still requests a tool', async () => {
  const ws = await makeWorkspace('mode-chat-tool-')
  const requests: any[] = []
  let harness: any
  try {
    harness = await createHarness({
      home: ws.home,
      cwd: ws.cwd,
      mode: 'chat',
      llmFactory: scriptedProvider(requests, () => [
        { type: 'tool-call', callId: 'call-1', name: 'echo_tool', arguments: '{}' },
        { type: 'done', finishReason: 'tool_calls' },
      ]),
    })
    harness.agent.send({ content: 'try a tool' })
    await assert.rejects(harness.agent.whenIdle(), /organization single does not allow tool calls/)

    assert.equal(requests.length, 1, 'the failing step must not be retried')
    const events = eventsOf(harness)
    assert.equal(events.some((event) => event.type === 'assistant/message'), false)
    assert.equal(events.some((event) => event.type === 'tool/result'), false, 'no tool may run under single')
    // provider 调用本身成功，attempt 记 completed；失败的是这一步的组织方式。
    const attempt = events.find((event) => event.type === 'assistant/attempt')
    assert.equal(attempt?.data.outcome, 'completed')
    const stepEnd = events.find((event) => event.type === 'step/end')
    assert.equal(stepEnd?.data.outcome, 'failed')
    assert.match(String(stepEnd?.data.error), /organization single does not allow tool calls/)
    assert.equal(events.find((event) => event.type === 'turn/end')?.data.outcome, 'failed')
  } finally {
    if (harness) await harness.dispose()
    await ws.dispose()
  }
})

test('react mode runs a tool loop and sends the tool result on the next request', async () => {
  const ws = await makeWorkspace('mode-react-')
  const requests: any[] = []
  let harness: any
  try {
    harness = await createHarness({
      home: ws.home,
      cwd: ws.cwd,
      mode: 'react',
      llmFactory: scriptedProvider(requests, (call) =>
        call === 1
          ? [
              { type: 'tool-call', callId: 'call-1', name: 'echo_tool', arguments: '{"text":"ping"}' },
              { type: 'done', finishReason: 'tool_calls' },
            ]
          : [
              { type: 'text-delta', text: 'tool finished' },
              { type: 'done', finishReason: 'stop' },
            ],
      ),
    })
    harness.ctx.present.registerOwner({
      state: 'echo-result',
      title: '回显结果',
      forms: ['inline'],
      lifetime: 'session',
      inspect: () => ({ hasContent: eventsOf(harness).some((event) => event.type === 'tool/result') }),
    })
    ;(harness as any).ctx.tools.declare({
      name: 'echo_tool',
      description: 'echo the input',
      parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
      execute(input: any) {
        return { content: `echo:${input.text}` }
      },
    })

    harness.agent.send({ content: 'use the tool' })
    await harness.agent.whenIdle()

    assert.equal(requests.length, 2)
    const declared = requests[0].tools.find((tool: any) => tool.name === 'echo_tool')
    assert.ok(declared, 'react must advertise the declared tool')
    assert.deepEqual(declared.parameters.properties.text.type, 'string')

    const messages = requests[1].messages
    assert.deepEqual(messages[0], requests[0].messages[0])
    assert.deepEqual(messages.map((message: any) => message.role), ['system', 'user', 'assistant', 'tool', 'user'])
    assert.equal(messages[1].content, 'use the tool')
    assert.equal(messages[2].toolCalls[0].callId, 'call-1')
    assert.equal(messages[3].toolCallId, 'call-1')
    assert.equal(messages[3].content, 'echo:ping')
    assert.match(messages[4].content, /^\[Harness context\]\n/)
    assert.match(requests[0].messages.at(-2).content, /present echo-result: 没有内容/)
    assert.match(messages[4].content, /present echo-result: 有内容/)

    const events = eventsOf(harness)
    const toolResult = events.find((event) => event.type === 'tool/result')
    assert.equal(toolResult?.data.content, 'echo:ping')
    assert.notEqual(toolResult?.data.isError, true)
    assert.equal(events.filter((event) => event.type === 'assistant/message').length, 2)
    assert.equal(events.find((event) => event.type === 'turn/end')?.data.outcome, 'completed')
    assert.deepEqual(
      harness.record.deriveMessages().map((message: any) => message.role),
      ['user', 'assistant', 'tool', 'assistant'],
    )
  } finally {
    if (harness) await harness.dispose()
    await ws.dispose()
  }
})

test('a sequence mode from <home>/modes runs one tool-less step, then the tool loop', async () => {
  const ws = await makeWorkspace('mode-plan-')
  const requests: any[] = []
  let harness: any
  try {
    await writeModeFile(ws.home, 'staged.md', `---
id: staged
description: "Sequence: one step without tools, then a tool loop."
capabilities:
  model:
    required: true
  tools:
    required: false
organization:
  kind: sequence
  phases:
    - id: plan
      organization: single
    - id: execute
      organization: tool-loop
---
Plan before executing. The first phase is a single reasoning step without tools.
`)
    harness = await createHarness({
      home: ws.home,
      cwd: ws.cwd,
      mode: 'staged',
      llmFactory: scriptedProvider(requests, (call) => {
        if (call === 1) {
          return [
            { type: 'text-delta', text: 'PLAN: call echo_tool once' },
            { type: 'done', finishReason: 'stop' },
          ]
        }
        if (call === 2) {
          return [
            { type: 'tool-call', callId: 'call-1', name: 'echo_tool', arguments: '{"text":"go"}' },
            { type: 'done', finishReason: 'tool_calls' },
          ]
        }
        return [
          { type: 'text-delta', text: 'EXECUTED' },
          { type: 'done', finishReason: 'stop' },
        ]
      }),
    })
    ;(harness as any).ctx.tools.declare({
      name: 'echo_tool',
      description: 'echo the input',
      parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
      execute(input: any) {
        return { content: `echo:${input.text}` }
      },
    })
    harness.agent.send({ content: 'plan then execute' })
    await harness.agent.whenIdle()

    assert.equal(requests.length, 3)
    assert.equal(requests[0].tools, undefined, 'the plan phase is a single step without a tool surface')
    assert.ok(
      requests[1].tools.some((tool: any) => tool.name === 'echo_tool'),
      'the execute phase advertises tools',
    )

    const events = eventsOf(harness)
    const headers = events.filter((event) => event.type === 'request/header').map((event) => event.data)
    assert.equal(headers.length, 3)
    assert.equal('tools' in headers[0], false)
    assert.ok(headers[1].tools.includes('echo_tool'))
    assert.deepEqual(
      events.filter((event) => event.type === 'step/start').map((event) => event.data.index),
      [1, 2, 3],
    )
    assert.deepEqual(
      harness.record.deriveMessages().map((message: any) => [message.role, message.content]),
      [
        ['user', 'plan then execute'],
        ['assistant', 'PLAN: call echo_tool once'],
        ['assistant', ''],
        ['tool', 'echo:go'],
        ['assistant', 'EXECUTED'],
      ],
    )
  } finally {
    if (harness) await harness.dispose()
    await ws.dispose()
  }
})

test('the same record can be read and continued by chat and react without migrating messages', async () => {
  const ws = await makeWorkspace('mode-record-')
  let sessionId = ''
  let reactMessages: any[] = []
  let reactEvents: any[] = []

  try {
    const reactRequests: any[] = []
    let reactHarness: any = await createHarness({
      home: ws.home,
      cwd: ws.cwd,
      mode: 'react',
      llmFactory: scriptedProvider(reactRequests, (call) =>
        call === 1
          ? [
              { type: 'tool-call', callId: 'call-1', name: 'echo_tool', arguments: '{"text":"x"}' },
              { type: 'done', finishReason: 'tool_calls' },
            ]
          : [
              { type: 'text-delta', text: 'first answer' },
              { type: 'done', finishReason: 'stop' },
            ],
      ),
    })
    try {
      reactHarness.ctx.tools.declare({
        name: 'echo_tool',
        description: 'echo',
        parameters: { type: 'object', properties: {} },
        execute() {
          return { content: 'echo-ok' }
        },
      })
      sessionId = reactHarness.sessionId
      reactHarness.agent.send({ content: 'first turn' })
      await reactHarness.agent.whenIdle()
      reactMessages = reactHarness.record.deriveMessages() as any[]
      reactEvents = eventsOf(reactHarness)
    } finally {
      await reactHarness.dispose()
    }

    const onDiskBefore = (await readSessionEvents(ws.home, sessionId)) as any[]
    assert.deepEqual(
      onDiskBefore.map((event) => event.seq),
      reactEvents.map((event) => event.seq),
    )

    const chatRequests: any[] = []
    let chatHarness: any = await createHarness({
      home: ws.home,
      cwd: ws.cwd,
      sessionId,
      mode: 'chat',
      llmFactory: scriptedProvider(chatRequests, () => [
        { type: 'text-delta', text: 'second answer' },
        { type: 'done', finishReason: 'stop' },
      ]),
    })
    try {
      // 打开会话不迁移消息：事件数与派生历史与 react 写入时一致。
      assert.equal(chatHarness.record.events().length, reactEvents.length)
      assert.deepEqual(chatHarness.record.deriveMessages(), reactMessages)

      chatHarness.agent.send({ content: 'second turn' })
      await chatHarness.agent.whenIdle()

      assert.equal(chatRequests.length, 1)
      assert.equal(chatRequests[0].tools, undefined, 'continuing as chat must not add a tool surface')
      const messages = chatRequests[0].messages
      assert.equal(messages.at(-2).role, 'user')
      assert.match(messages.at(-2).content, /^\[Harness context\]\n/)
      assert.deepEqual(messages.at(-1), { role: 'user', content: 'second turn' })
      const history = messages.slice(1, -2)
      assert.deepEqual(
        history.map((message: any) => message.role),
        ['user', 'assistant', 'tool', 'assistant'],
      )
      assert.equal(history[0].content, 'first turn')
      assert.deepEqual(history[1].toolCalls, [
        { callId: 'call-1', name: 'echo_tool', arguments: '{"text":"x"}' },
      ])
      assert.equal(history[2].toolCallId, 'call-1')
      assert.equal(history[2].content, 'echo-ok')
      assert.equal(history[3].content, 'first answer')

      // 原有事件前缀逐条不变，没有迁移/重写。
      const after = eventsOf(chatHarness)
      assert.deepEqual(after.slice(0, reactEvents.length), reactEvents)
      assert.ok(after.length > reactEvents.length)
      assert.equal((await readSessionMeta(ws.home, sessionId) as any).mode, 'chat')
    } finally {
      await chatHarness.dispose()
    }

    // 再用 react 读同一份 record：旧前缀不变，只追加新事件。
    let reactAgain: any = await createHarness({
      home: ws.home,
      cwd: ws.cwd,
      sessionId,
      mode: 'react',
      llmFactory: scriptedProvider([], () => [
        { type: 'text-delta', text: 'third answer' },
        { type: 'done', finishReason: 'stop' },
      ]),
    })
    try {
      assert.deepEqual(reactAgain.record.events().slice(0, reactEvents.length), reactEvents)
      reactAgain.agent.send({ content: 'third turn' })
      await reactAgain.agent.whenIdle()
      // chat 一轮追加 2 条消息，随后 react 一轮再追加 2 条。
      assert.equal(reactAgain.record.deriveMessages().length, reactMessages.length + 4)
    } finally {
      await reactAgain.dispose()
    }
  } finally {
    await ws.dispose()
  }
})

test('resume restores the session header mode and an explicit mode overrides it', async () => {
  const ws = await makeWorkspace('mode-resume-')
  let sessionId = ''
  try {
    let first: any = await createHarness({
      home: ws.home,
      cwd: ws.cwd,
      mode: 'chat',
      llmFactory: scriptedProvider([], () => [
        { type: 'text-delta', text: 'first' },
        { type: 'done', finishReason: 'stop' },
      ]),
    })
    try {
      sessionId = first.sessionId
      first.agent.send({ content: 'hello' })
      await first.agent.whenIdle()
      assert.equal((await readSessionMeta(ws.home, sessionId) as any).mode, 'chat')
    } finally {
      await first.dispose()
    }

    // resume:true 从会话头恢复 chat（没有显式 --mode）。
    const resumedRequests: any[] = []
    let resumed: any = await createHarness({
      home: ws.home,
      cwd: ws.cwd,
      resume: true,
      llmFactory: scriptedProvider(resumedRequests, () => [
        { type: 'text-delta', text: 'resumed' },
        { type: 'done', finishReason: 'stop' },
      ]),
    })
    try {
      assert.equal(resumed.sessionId, sessionId)
      assert.equal((await readSessionMeta(ws.home, sessionId) as any).mode, 'chat')
      resumed.agent.send({ content: 'still chat' })
      await resumed.agent.whenIdle()
      assert.equal(resumedRequests.length, 1)
      assert.equal(resumedRequests[0].tools, undefined, 'restored chat keeps the single organization')
    } finally {
      await resumed.dispose()
    }

    // 显式 mode 覆盖会话头。
    const overrideRequests: any[] = []
    let override: any = await createHarness({
      home: ws.home,
      cwd: ws.cwd,
      sessionId,
      mode: 'react',
      llmFactory: scriptedProvider(overrideRequests, () => [
        { type: 'text-delta', text: 'react now' },
        { type: 'done', finishReason: 'stop' },
      ]),
    })
    try {
      assert.equal((await readSessionMeta(ws.home, sessionId) as any).mode, 'react')
      override.agent.send({ content: 'switch mode' })
      await override.agent.whenIdle()
      assert.equal(overrideRequests.length, 1)
      assert.ok(
        overrideRequests[0].tools.some((tool: any) => tool.name === 'read_file'),
        'explicit react mode must advertise the tool surface',
      )
    } finally {
      await override.dispose()
    }
  } finally {
    await ws.dispose()
  }
})

test('a chat override without the model capability fails closed before any model call', async () => {
  const ws = await makeWorkspace('mode-nomodel-')
  let harness: any
  const requests: any[] = []
  try {
    // 同名文件覆盖内置 chat，并且不声明 model 能力。
    await writeModeFile(
      ws.home,
      'chat.md',
      '---\nid: chat\ndescription: chat without model\ncapabilities: {}\norganization: single\n---\nNo model capability is declared here.\n',
    )
    const overridden = await loadMode(ws.home, 'chat')
    assert.deepEqual(overridden.capabilities, {})

    harness = await createHarness({
      home: ws.home,
      cwd: ws.cwd,
      mode: 'chat',
      llmFactory: scriptedProvider(requests, () => [
        { type: 'text-delta', text: 'must never be sent' },
        { type: 'done', finishReason: 'stop' },
      ]),
    })
    harness.agent.send({ content: 'hello' })
    await assert.rejects(harness.agent.whenIdle(), /requires the "model" capability/)
    assert.equal(requests.length, 0, 'fail-closed means no provider request')
    assert.deepEqual(eventsOf(harness), [], 'a binding rejected before the turn writes no events')
  } finally {
    if (harness) await harness.dispose()
    await ws.dispose()
  }
})
