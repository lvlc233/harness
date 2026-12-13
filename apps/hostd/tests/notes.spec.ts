/**
 * 灵感集落盘契约：追加、顺序、时间戳、坏行暴露。
 *
 * 这里只测 `notes.ts` 的文件行为——读写格式是一条一行 JSON，整份原子重写，
 * 坏文件直接报错而不是被丢掉伪装成功。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { addNote, readNotes } from '../src/notes.ts'

/** 建一个临时 home。 */
async function home(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'harness-notes-home-'))
}

test('没有文件时读出空集，不是报错', async () => {
  const h = await home()
  assert.deepEqual(await readNotes(h), { schemaVersion: 1, notes: [] })
})

test('追加按写入顺序排列，每条带 ISO 时间', async () => {
  const h = await home()
  await addNote(h, '第一条')
  const second = await addNote(h, '第二条')
  const all = await readNotes(h)
  assert.equal(all.notes.length, 2)
  assert.equal(all.notes[0]?.text, '第一条')
  assert.equal(all.notes[1]?.text, '第二条')
  assert.deepEqual(second.notes, all.notes)
  for (const note of all.notes) {
    assert.ok(!Number.isNaN(Date.parse(note.at)), `at 应是 ISO 时间，实际 ${note.at}`)
  }
})

test('落盘格式是一条一行 JSON', async () => {
  const h = await home()
  await addNote(h, '带\n换行与"引号"的想法')
  const text = await readFile(join(h, 'notes', 'ideas.jsonl'), 'utf8')
  const lines = text.trim().split('\n')
  assert.equal(lines.length, 1)
  assert.deepEqual(JSON.parse(lines[0] ?? ''), (await readNotes(h)).notes[0])
})

test('坏行直接报错，不丢掉伪装成功', async () => {
  const h = await home()
  await mkdir(join(h, 'notes'), { recursive: true })
  await writeFile(join(h, 'notes', 'ideas.jsonl'), '{"text":"ok","at":"2026-01-01T00:00:00.000Z"}\n坏行\n', 'utf8')
  await assert.rejects(() => readNotes(h), /第 2 行不是合法 JSON/)
})
