import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { createHarness } from '@new-harness/base'
import type { ProviderFactory } from '@new-harness/llm'
import { startHostd } from '../src/hostd.ts'

test('Studio record action is explicit, uses selected stored session, and preserves evidence', async () => {
  const home = await mkdtemp(join(tmpdir(), 'trajectory-studio-api-'))
  const cwd = await mkdtemp(join(tmpdir(), 'trajectory-studio-cwd-'))
  const route = { provider: 'test', model: 'classifier' }
  const original = 'Inspect the source. Verify the finding.'
  let calls = 0
  let fail = false
  const llmFactory: ProviderFactory = () => ({
    async *stream(request) {
      calls++
      assert.equal(request.toolChoice?.name, 'submit_annotations')
      const input = JSON.parse(request.messages[1]!.content as string)
      yield {
        type: 'tool-call', name: 'submit_annotations', callId: 'annotation',
        arguments: JSON.stringify({ segments: [{ first: fail ? 1 : 0, last: input.parts.length - 1, label: 'inspect' }] }),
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
      await harness.record.append('user/message', { content: original })
    } finally {
      await harness.dispose()
    }
    host = await startHostd({ port: 0, home, cwd, route, llmFactory })
    const query = '?sessionId=' + encodeURIComponent(session)
    const viewUrl = host.url + '/api/record-views/trajectory-segments' + query
    const actionUrl = host.url + '/api/record-actions/trajectory-annotate' + query
    const initial = await fetch(viewUrl)
    assert.equal(initial.status, 200)
    const before = await initial.json() as any
    assert.equal(before.sources[0].parts.map((part: any) => part.text).join(''), original)
    assert.equal(calls, 0)
    const getters = await fetch(actionUrl)
    assert.equal(getters.status, 404)
    assert.equal(calls, 0)
    const rejected = await fetch(actionUrl, {
      method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://not-the-harness.invalid' },
      body: '{}',
    })
    assert.equal(rejected.status, 403)
    assert.equal(calls, 0)
    const unknown = await fetch(host.url + '/api/record-actions/trajectory-annotate?sessionId=missing', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    })
    assert.equal(unknown.status, 404)
    assert.equal(calls, 0)
    const post = () => fetch(actionUrl, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ fromSeq: before.fromSeq, toSeq: before.toSeq, ...route }),
    })
    const response = await post()
    assert.equal(response.status, 200, await response.clone().text())
    const result = await response.json() as any
    assert.equal(result.sessionId, session)
    assert.deepEqual(result.sources[0].annotations, [{ start: 0, end: original.length, text: original, label: 'inspect' }])
    assert.equal(calls, 1)
    assert.deepEqual(await (await fetch(viewUrl)).json(), before)
    fail = true
    const failure = await post()
    assert.equal(failure.status, 500)
    assert.match(await failure.text(), /gap/)
    assert.equal(calls, 2)
  } finally {
    await host?.close()
    await rm(home, { recursive: true, force: true })
    await rm(cwd, { recursive: true, force: true })
  }
})
