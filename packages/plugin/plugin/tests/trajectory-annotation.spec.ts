import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { Context } from 'cordis'
import ToolRegistry from '@new-harness/tools'
import RecordStore from '@new-harness/record'
import type { RecordId } from '@new-harness/record'
import LlmRegistry from '@new-harness/llm'
import { PluginHost, RecordViews, RecordActions } from '../src/index.ts'

const pluginDir = fileURLToPath(new URL('../../trajectory-annotation/', import.meta.url))
const pluginName = '@new-harness/trajectory-annotation'

test('official trajectory plugin anchors exact text, reuses a completed selection and reports invalid coverage', async () => {
  const home = await mkdtemp(join(tmpdir(), 'harness-trajectory-'))
  const ctx = new Context()
  await ctx.use(ToolRegistry)
  await ctx.use(RecordStore)
  await ctx.use(LlmRegistry)
  new RecordViews(ctx)
  new RecordActions(ctx)
  const host = new PluginHost(ctx, { home })
  try {
    const installed = await host.install(pluginDir)
    assert.equal(installed.status, 'loaded')
    assert.deepEqual(ctx.recordViews.list(), ['trajectory-annotations', 'trajectory-segments'])
    const record = ctx.records.create({ kind: 'memory' }, 'research-session' as RecordId)
    const input = 'Read the source. Then check it.\n再核对。'
    await record.append('user/message', { content: input })
    await record.append('assistant/message', { content: 'I inspected the file.' })
    const snapshot = JSON.stringify(record.events())

    // 真实插件宿主安装后调用同一份 record 读视图；视图不会调用模型。
    const view = await ctx.recordViews.run('trajectory-segments', record.events(), {
      sessionId: record.id, args: { fromSeq: '0', toSeq: '0' },
    }) as { sources: Array<{ seq: number; field: string; parts: Array<{ text: string; start: number; end: number }> }> }
    assert.equal(view.sources.length, 1)
    assert.equal(view.sources[0]!.field, 'content')
    assert.equal(view.sources[0]!.parts.map((part) => part.text).join(''), input)
    for (const part of view.sources[0]!.parts) assert.equal(input.slice(part.start, part.end), part.text)
    await assert.rejects(ctx.recordViews.run('trajectory-segments', record.events(), {
      sessionId: record.id, args: { toSeq: '99' },
    }), /beyond the record head/)

    let fail = false
    let count = 0
    ctx.llm.register('test', () => ({
      async *stream(request) {
        count++
        assert.equal(request.toolChoice?.name, 'submit_annotations')
        const source = JSON.parse(request.messages[1]!.content as string) as { parts: unknown[] }
        yield {
          type: 'tool-call', callId: 'annotation-result', name: 'submit_annotations',
          arguments: JSON.stringify({ segments: [{ first: fail ? 1 : 0, last: source.parts.length - 1, label: 'request' }] }),
        }
        yield { type: 'done', finishReason: 'tool-calls', usage: { inputTokens: 10, outputTokens: 2 } }
      },
    }))
    const run = async (sessionId = record.id, model = 'classifier') => (await ctx.tools.execute([{
      name: 'trajectory_annotate',
      callId: 'call-annotation',
      arguments: JSON.stringify({ sessionId, fromSeq: 0, toSeq: 0, provider: 'test', model }),
    }])).results[0]!

    const result = await run()
    assert.equal(result.isError, false, result.content)
    const output = JSON.parse(result.content)
    assert.equal(output.sessionId, record.id)
    assert.equal(output.sources[0].seq, 0)
    assert.deepEqual(output.sources[0].annotations, [{ start: 0, end: input.length, label: 'request', text: input }])
    assert.equal(output.sources[0].attempts[0].model, 'classifier')
    assert.equal(output.sources[0].attempts[0].usage.inputTokens, 10)
    assert.equal(count, 1)
    assert.equal(JSON.stringify(record.events()), snapshot)

    const uiResult = await ctx.recordActions.run('trajectory-annotate', record.events(), {
      sessionId: record.id, args: { fromSeq: 0, toSeq: 0, provider: 'test', model: 'classifier' },
      signal: new AbortController().signal,
    }) as typeof output
    assert.deepEqual(uiResult.sources[0].annotations, output.sources[0].annotations)
    assert.equal(count, 1)
    assert.equal(JSON.stringify(record.events()), snapshot)

    fail = true
    // 不同模型是不同标注范围身份；不能拿上一模型的结果假装重新标注。
    const bad = await run(record.id, 'other-classifier')
    assert.equal(bad.isError, true)
    assert.equal(JSON.parse(bad.content).sources[0].status, 'failed')
    assert.match(JSON.parse(bad.content).sources[0].error, /seq 0 content.*gap/)
    assert.equal((await run('not-open' as RecordId)).isError, true)
    assert.equal(count, 2)
    const recovered = await ctx.recordViews.run('trajectory-annotations', record.events(), {
      sessionId: record.id, args: {},
    }) as { result: typeof output }
    assert.equal(recovered.result.route.model, 'other-classifier')
    assert.equal(recovered.result.sources[0].status, 'failed')
    assert.equal(count, 2)

    await host.disable(pluginName)
    assert.deepEqual(ctx.recordViews.list(), [])
    assert.equal(ctx.recordActions.has('trajectory-annotate'), false)
    assert.ok(!ctx.tools.schemas().some((schema) => schema.name === 'trajectory_annotate'))
  } finally {
    await host.dispose()
    await ctx.fiber.dispose()
    await rm(home, { recursive: true, force: true })
  }
})

test('segmentation preserves original block and tool-call anchors without duplicate flattened text', async () => {
  const home = await mkdtemp(join(tmpdir(), 'harness-trajectory-sources-'))
  const ctx = new Context()
  await ctx.use(ToolRegistry)
  await ctx.use(RecordStore)
  new RecordViews(ctx)
  new RecordActions(ctx)
  const host = new PluginHost(ctx, { home })
  try {
    assert.equal((await host.install(pluginDir)).status, 'loaded')
    const record = ctx.records.create({ kind: 'memory' }, 'sources' as RecordId)
    const callId = 'read-call' as import('@new-harness/record').CallId
    await record.append('assistant/message', {
      content: 'Checking file.',
      blocks: [
        { type: 'reasoning', text: 'Need evidence.' },
        { type: 'text', text: 'Checking file.' },
      ],
      toolCalls: [{ callId, name: 'read', arguments: '{"path":"main.ts"}' }],
    })
    await record.append('tool/call', { callId, name: 'read' })
    await record.append('tool/result', { callId, content: 'Not found.', isError: true })
    const view = await ctx.recordViews.run('trajectory-segments', record.events(), {
      sessionId: record.id, args: {},
    }) as { sources: Array<{ seq: number; field: string; toolName?: string; isError?: boolean; callId?: string }> }
    assert.deepEqual(view.sources.map(({ seq, field }) => [seq, field]), [
      [0, 'blocks[0].text'], [0, 'blocks[1].text'], [0, 'toolCalls[0].arguments'], [2, 'content'],
    ])
    assert.equal(view.sources[2]!.toolName, 'read')
    assert.equal(view.sources[3]!.toolName, 'read')
    assert.equal(view.sources[3]!.callId, callId)
    assert.equal(view.sources[3]!.isError, true)
  } finally {
    await host.dispose()
    await ctx.fiber.dispose()
    await rm(home, { recursive: true, force: true })
  }
})
