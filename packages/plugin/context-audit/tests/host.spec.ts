import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHarness } from '@new-harness/base'
import { loadProfile } from '@new-harness/profile'

/** 用真实安装路径检验插件在不同装配下的生命周期。 */
async function install(t: TestContext, present: boolean) {
  const root = await mkdtemp(join(tmpdir(), 'harness-context-audit-'))
  const home = join(root, 'home')
  const profile = await loadProfile(home)
  const harness = await createHarness({
    home, cwd: root,
    profile: present ? profile : { ...profile, compose: [{ id: 'present', disabled: true }] },
    llmFactory: () => ({
      async *stream() {
        yield { type: 'text-delta', text: 'done' }
        yield { type: 'done', finishReason: 'stop', usage: { inputTokens: 80, outputTokens: 10, cacheReadTokens: 32 } }
      },
    }),
  })
  t.after(async () => {
    await harness.dispose()
    await rm(root, { recursive: true, force: true })
  })
  const installed = await harness.ctx.pluginHost.install(fileURLToPath(new URL('../host/', import.meta.url)))
  assert.equal(installed.status, 'loaded', installed.error)
  const tool = async (args: object) => {
    const execution = await harness.ctx.tools.execute(
      [{ callId: 'audit', name: 'context_audit', arguments: JSON.stringify(args) }],
      { agent: harness.agent.agent },
    )
    return execution.results[0]!
  }
  return { harness, tool }
}

test('上下文与用量的目录、上屏事件、视图与工具共用当前 record，卸载一并撤回', async (t) => {
  const { harness, tool } = await install(t, true)
  const { ctx, sessionId, record } = harness
  const owner = () => ctx.present.catalog(sessionId).find((item) => item.state === 'plugin:context-audit')
  assert.equal(owner()?.title, '上下文与用量')
  assert.equal(owner()?.hasContent, false)
  harness.agent.send({ content: 'hello' })
  await harness.agent.whenIdle()
  assert.equal(owner()?.hasContent, true)
  assert.equal(ctx.present.catalog('other').find((item) => item.state === 'plugin:context-audit')?.hasContent, false)
  const before = record.seq
  const view = await ctx.recordViews.run('context-audit', record.events(), { sessionId, args: {} }) as {
    sessionId: string; summary: { steps: number; inputTokens: number }; realReceipts: { readTokens: number }
  }
  assert.equal(view.sessionId, sessionId)
  assert.equal(view.summary.steps, 1)
  assert.equal(view.summary.inputTokens, 80)
  assert.equal(view.realReceipts.readTokens, 32)
  const result = await tool({})
  assert.equal(result.isError, false, result.content)
  assert.equal(JSON.parse(result.content).numbers.inputTokens, view.summary.inputTokens)
  assert.equal(JSON.parse((await tool({ view: 'step', stepId: '1:1' })).content).step.id, '1:1')
  assert.equal((await tool({ view: 'step', stepId: 'unknown' })).isError, true)
  assert.equal(record.seq, before)
  await ctx.present.accept(record, {
    ok: true,
    present: { form: 'focused', by: 'user', reason: '查看上下文', blocks: [{ state: 'plugin:context-audit', params: {} }] },
  })
  assert.equal(record.events().at(-1)?.type, 'present/action')
  await ctx.pluginHost.unload('context-audit')
  assert.equal(owner(), undefined)
  assert.equal(ctx.recordViews.has('context-audit'), false)
  assert.equal(ctx.tools.schemas().some((entry) => entry.name === 'context_audit'), false)
})

test('没有 present 时仍可独立使用上下文工具和视图', async (t) => {
  const { harness, tool } = await install(t, false)
  assert.equal(harness.ctx.get('present'), undefined)
  assert.equal(harness.ctx.recordViews.has('context-audit'), true)
  const result = await tool({ view: 'summary' })
  assert.equal(result.isError, false, result.content)
  assert.equal(JSON.parse(result.content).sessionId, harness.sessionId)
})
