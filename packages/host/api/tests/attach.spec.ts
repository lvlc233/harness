/**
 * 原始文件上传的契约测试：保存、重名、路径净化、大小上限与列表。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { listAttachments, sanitizeName, saveAttachment } from '../src/attach.ts'

test('1) 保存附件并返回相对路径', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-attach-'))
  const saved = await saveAttachment(cwd, 'a.txt', new TextEncoder().encode('hello'))
  assert.equal(saved.path, 'attachments/a.txt')
  assert.equal(saved.bytes, 5)
  assert.equal(await readFile(join(cwd, saved.path), 'utf8'), 'hello')
})

test('2) 重名自动编号', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-attach-'))
  await saveAttachment(cwd, 'a.txt', new Uint8Array([1]))
  const second = await saveAttachment(cwd, 'a.txt', new Uint8Array([2]))
  assert.equal(second.path, 'attachments/a-1.txt')
})

test('3) 路径被净化到 basename，非法名字报错', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-attach-'))
  const saved = await saveAttachment(cwd, '../evil.txt', new Uint8Array([1]))
  assert.equal(saved.path, 'attachments/evil.txt')
  assert.throws(() => sanitizeName('..'), /invalid attachment name/)
  assert.throws(() => sanitizeName('   '), /invalid attachment name/)
})

test('4) 超过大小上限报错，列表按名字排序', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-attach-'))
  await assert.rejects(
    () => saveAttachment(cwd, 'big.bin', new Uint8Array(20), { maxBytes: 10 }),
    /limit is 10/,
  )
  await saveAttachment(cwd, 'b.txt', new Uint8Array([1]))
  await saveAttachment(cwd, 'a.txt', new Uint8Array([1]))
  assert.deepEqual(await listAttachments(cwd), ['a.txt', 'b.txt'])
})
