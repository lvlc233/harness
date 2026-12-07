/**
 * 会话导出的契约测试：标题、消息、工具调用/结果、缺失与非法 id。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SESSION_FORMAT_VERSION } from '@new-harness/session-persistence-jsonl'
import { exportSession } from '../src/index.ts'

/**
 * 建一个带会话的 home。
 * @returns home 目录。
 */
async function home() {
  const dir = await mkdtemp(join(tmpdir(), 'harness-export-'))
  await mkdir(join(dir, 'sessions'), { recursive: true })
  const events = [
    { seq: 0, time: 1000, type: 'user/message', data: { content: 'hello' } },
    { seq: 1, time: 2000, type: 'assistant/message', data: { content: 'calling', toolCalls: [{ callId: 'c1', name: 'read_file', arguments: '{"path":"a"}' }] } },
    { seq: 2, time: 3000, type: 'tool/result', data: { callId: 'c1', content: 'boom', isError: true } },
  ]
  const header = {
    format: 'new-harness.session',
    version: SESSION_FORMAT_VERSION,
    recordId: 's1',
    meta: {},
    session: { title: 'Demo Session' },
  }
  await writeFile(
    join(dir, 'sessions', 's1.jsonl'),
    [header, ...events].map((line) => JSON.stringify(line)).join('\n') + '\n',
    'utf8',
  )
  return dir
}

test('1) 导出标题、消息、工具调用与结果', async () => {
  const dir = await home()
  const result = await exportSession(dir, 's1')
  assert.equal(result.title, 'Demo Session')
  assert.match(result.markdown, /^# Demo Session/m)
  assert.match(result.markdown, /## User/)
  assert.match(result.markdown, /hello/)
  assert.match(result.markdown, /## Assistant/)
  assert.match(result.markdown, /tool call: `read_file`/)
  assert.match(result.markdown, /> tool error: boom/)
})

test('2) 缺失会话与非法 id 报错', async () => {
  const dir = await home()
  await assert.rejects(() => exportSession(dir, 'missing'), /not found/)
  await assert.rejects(() => exportSession(dir, '../s1'), /invalid session id/)
})
