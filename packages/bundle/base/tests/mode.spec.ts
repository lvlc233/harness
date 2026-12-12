/**
 * base 的模式契约测试：默认 react、chat 无工具面、模式文件覆盖、持久化恢复、
 * 计划开关的可用边界，以及能力缺失/坏文件的失败关闭。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ChatRequest, LlmContent, ProviderFactory } from '@new-harness/llm'
import { readSessionMeta } from '@new-harness/session-persistence-jsonl'
import { createHarness } from '../src/index.ts'

/**
 * 建一个临时 cwd 与 home。
 * @returns 两个目录。
 */
async function dirs() {
  return {
    cwd: await mkdtemp(join(tmpdir(), 'harness-mode-cwd-')),
    home: await mkdtemp(join(tmpdir(), 'harness-mode-home-')),
  }
}

/**
 * 把消息正文压成文本。
 * @param content - 消息正文。
 * @returns 字符串本身或文本块拼接结果。
 */
function textOf(content: LlmContent | undefined): string {
  if (typeof content === 'string') return content
  return (content ?? []).map((block) => (block.type === 'text' ? block.text : '')).join('')
}

/**
 * 造一个记录每个请求、固定回 ok 的 provider。
 * @returns 请求观察面与工厂。
 */
function capture(): { requests: ChatRequest[]; factory: ProviderFactory } {
  const requests: ChatRequest[] = []
  return {
    requests,
    factory: () => ({
      async *stream(request: ChatRequest) {
        requests.push(request)
        yield { type: 'text-delta', text: 'ok' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }),
  }
}

/** 写一个模式文件。 */
async function writeModeFile(home: string, name: string, text: string): Promise<void> {
  await mkdir(join(home, 'modes'), { recursive: true })
  await writeFile(join(home, 'modes', `${name}.md`), text, 'utf8')
}

test('1) 默认 react：工具面保留，模式 prompt 进 system，会话头持久化模式', async () => {
  const { cwd, home } = await dirs()
  const captured = capture()
  const harness = await createHarness({ cwd, home, llmFactory: captured.factory })
  try {
    assert.equal(harness.mode.id, 'react')
    harness.agent.send({ content: 'hi' })
    await harness.agent.whenIdle()
    assert.ok((captured.requests[0]?.tools?.length ?? 0) > 0)
    assert.match(textOf(captured.requests[0]?.messages[0]?.content), /Work step by step/)
    assert.equal((await readSessionMeta(home, harness.sessionId)).mode, 'react')
  } finally {
    await harness.dispose()
  }
})

test('2) chat：无工具面；resume 沿用会话头里的模式', async () => {
  const { cwd, home } = await dirs()
  const captured = capture()
  const first = await createHarness({ cwd, home, mode: 'chat', llmFactory: captured.factory })
  assert.equal(first.mode.id, 'chat')
  first.agent.send({ content: 'hi' })
  await first.agent.whenIdle()
  assert.equal(captured.requests[0]?.tools, undefined)
  assert.match(textOf(captured.requests[0]?.messages[0]?.content), /No tools are available in this mode/)
  const sessionId = first.sessionId
  await first.dispose()

  const resumed = await createHarness({ cwd, home, resume: true, llmFactory: captured.factory })
  try {
    assert.equal(resumed.sessionId, sessionId)
    assert.equal(resumed.mode.id, 'chat')
    assert.equal((await readSessionMeta(home, sessionId)).mode, 'chat')
  } finally {
    await resumed.dispose()
  }
})

test('3) 同名模式文件覆盖内置模式，正文成为 system 附加段', async () => {
  const { cwd, home } = await dirs()
  await writeModeFile(home, 'chat', `---
id: chat
description: local chat
capabilities:
  model:
    required: true
organization: single
---
LOCAL CHAT MODE.
`)
  const captured = capture()
  const harness = await createHarness({ cwd, home, mode: 'chat', llmFactory: captured.factory })
  try {
    harness.agent.send({ content: 'hi' })
    await harness.agent.whenIdle()
    assert.match(textOf(captured.requests[0]?.messages[0]?.content), /LOCAL CHAT MODE\./)
    assert.equal(captured.requests[0]?.tools, undefined)
  } finally {
    await harness.dispose()
  }
})

test('4) 未知模式与坏模式文件失败关闭', async () => {
  const { cwd, home } = await dirs()
  await assert.rejects(
    () => createHarness({ cwd, home, mode: 'missing', llmFactory: capture().factory }),
    /unknown agent mode "missing"/,
  )
  await writeModeFile(home, 'react', `---
id: react
skeleton:
  - id: step1
organization: single
---
bad
`)
  await assert.rejects(
    () => createHarness({ cwd, home, llmFactory: capture().factory }),
    /unknown field "skeleton"/,
  )
})

test('5) 计划是会话策略：react 上可开，single-only 模式不能开', async () => {
  const { cwd, home } = await dirs()
  const react = await createHarness({ cwd, home, mode: 'react', llmFactory: capture().factory })
  try {
    assert.equal(react.mode.id, 'react')
    assert.equal(react.planning, false, '计划不默认开启，由人切换')
    assert.equal(await react.setPlanning(true), true)
    assert.equal(react.planning, true)
    await react.setPlanning(false)
  } finally {
    await react.dispose()
  }
  const chat = await createHarness({ cwd, home, mode: 'chat', llmFactory: capture().factory })
  try {
    await assert.rejects(
      () => chat.setPlanning(true),
      /planning requires a tool-loop phase/,
    )
  } finally {
    await chat.dispose()
  }
})

test('6) 模式要求的能力缺席时启动失败', async () => {
  const { cwd, home } = await dirs()
  await writeModeFile(home, 'guarded', `---
id: guarded
capabilities:
  model:
    required: true
  approval:
    required: true
organization: single
---
guarded
`)
  await assert.rejects(
    () => createHarness({ cwd, home, mode: 'guarded', llmFactory: capture().factory }),
    /requires the "approval" capability, but this harness does not provide it/,
  )
})
