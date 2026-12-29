import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { createHarness } from '@new-harness/base'
import type { ProviderFactory } from '@new-harness/llm'
import { startHostd } from '../src/hostd.ts'

test('Studio annotation retains good sources across partial failure and host restart; explicit retry only calls incomplete sources', async () => {
  const home = await mkdtemp(join(tmpdir(), 'trajectory-studio-api-'))
  const cwd = await mkdtemp(join(tmpdir(), 'trajectory-studio-cwd-'))
  const route = { provider: 'test', model: 'classifier' }
  const original = ['读取原文。', '核对观察结果。', '说明结论。']
  const calls: string[] = []
  let failThird = true
  const llmFactory: ProviderFactory = () => ({
    async *stream(request) {
      assert.equal(request.toolChoice?.name, 'submit_annotations')
      const input = JSON.parse(request.messages[1]!.content as string)
      const source = input.parts.map((part: any) => part.text).join('')
      calls.push(source)
      yield {
        type: 'tool-call', name: 'submit_annotations', callId: 'annotation',
        arguments: JSON.stringify({ segments: [{ first: failThird && source === original[2] ? 1 : 0, last: input.parts.length - 1, label: 'inspect' }] }),
      }
      yield { type: 'done', finishReason: 'tool-calls', usage: { inputTokens: 12, outputTokens: 8 } }
    },
  })
  let host: Awaited<ReturnType<typeof startHostd>> | undefined
  try {
    const harness = await createHarness({ cwd, home, route, llmFactory })
    const session = harness.sessionId
    try {
      const plugin = await harness.ctx.pluginHost.install(fileURLToPath(new URL('../../../packages/plugin/trajectory-annotation/', import.meta.url)))
      assert.equal(plugin.status, 'loaded')
      await harness.record.append('user/message', { content: original[0]! })
      await harness.record.append('assistant/message', { content: original[1]! })
      await harness.record.append('user/message', { content: original[2]! })
    } finally {
      await harness.dispose()
    }
    host = await startHostd({ port: 0, home, cwd, route, llmFactory })
    const query = '?sessionId=' + encodeURIComponent(session)
    const viewUrl = () => host!.url + '/api/record-views/trajectory-segments' + query
    const resultUrl = () => host!.url + '/api/record-views/trajectory-annotations' + query
    const actionUrl = () => host!.url + '/api/record-actions/trajectory-annotate' + query
    const initial = await fetch(viewUrl())
    assert.equal(initial.status, 200)
    const before = await initial.json() as any
    assert.deepEqual(before.sources.map((entry: any) => entry.parts.map((part: any) => part.text).join('')), original)
    assert.equal(calls.length, 0)
    const getters = await fetch(actionUrl())
    assert.equal(getters.status, 404)
    assert.equal(calls.length, 0)
    const rejected = await fetch(actionUrl(), {
      method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://not-the-harness.invalid' },
      body: '{}',
    })
    assert.equal(rejected.status, 403)
    assert.equal(calls.length, 0)
    const unknown = await fetch(host.url + '/api/record-actions/trajectory-annotate?sessionId=missing', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    })
    assert.equal(unknown.status, 404)
    assert.equal(calls.length, 0)
    const post = () => fetch(actionUrl(), {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ fromSeq: before.fromSeq, toSeq: before.toSeq, ...route }),
    })
    const response = await post()
    assert.equal(response.status, 200, await response.clone().text())
    const partial = await response.json() as any
    assert.equal(partial.sessionId, session)
    assert.deepEqual(partial.sources.map((source: any) => source.status), ['completed', 'completed', 'failed'])
    assert.deepEqual(partial.sources[0].annotations, [{ start: 0, end: original[0]!.length, text: original[0], label: 'inspect' }])
    assert.deepEqual(partial.sources[1].annotations, [{ start: 0, end: original[1]!.length, text: original[1], label: 'inspect' }])
    assert.match(partial.sources[2].error, /gap/)
    assert.deepEqual(calls, original)
    assert.deepEqual(await (await fetch(viewUrl())).json(), before)
    const saved = await fetch(resultUrl())
    assert.equal(saved.status, 200, await saved.clone().text())
    assert.deepEqual((await saved.json() as any).result, partial)
    assert.deepEqual(calls, original)

    // 新宿主读到同一持久化结果，而不是内存中的浏览器状态。
    await host.close()
    host = await startHostd({ port: 0, home, cwd, route, llmFactory })
    const reopened = await fetch(resultUrl())
    assert.equal(reopened.status, 200, await reopened.clone().text())
    assert.deepEqual((await reopened.json() as any).result, partial)
    assert.deepEqual(calls, original)

    failThird = false
    const retried = await post()
    assert.equal(retried.status, 200, await retried.clone().text())
    const complete = await retried.json() as any
    assert.deepEqual(complete.sources.map((source: any) => source.status), ['completed', 'completed', 'completed'])
    assert.deepEqual(complete.sources.slice(0, 2), partial.sources.slice(0, 2))
    assert.deepEqual(complete.sources[2].annotations, [{ start: 0, end: original[2]!.length, text: original[2], label: 'inspect' }])
    assert.equal(complete.sources[2].attempts.length, 2)
    assert.deepEqual(calls, [...original, original[2]])
    assert.deepEqual((await (await fetch(resultUrl())).json() as any).result, complete)
    assert.deepEqual(await (await fetch(viewUrl())).json(), before)
    const repeat = await post()
    assert.equal(repeat.status, 200)
    assert.deepEqual(await repeat.json(), complete)
    assert.deepEqual(calls, [...original, original[2]])
  } finally {
    await host?.close()
    await rm(home, { recursive: true, force: true })
    await rm(cwd, { recursive: true, force: true })
  }
})
