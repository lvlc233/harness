/**
 * 存储的契约测试：缺失、读写、覆盖、坏 JSON、嵌套目录与 JsonStore。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { JsonStore, readJson, writeJson } from '../src/index.ts'

test('1) 缺失文件返回 undefined，写入后能读回', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'harness-storage-'))
  const path = join(dir, 'nested', 'data.json')
  assert.equal(await readJson(path), undefined)
  await writeJson(path, { a: 1 })
  assert.deepEqual(await readJson(path), { a: 1 })
})

test('2) 覆盖写与坏 JSON', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'harness-storage-'))
  const path = join(dir, 'data.json')
  await writeJson(path, { a: 1 })
  await writeJson(path, { b: 2 })
  assert.deepEqual(await readJson(path), { b: 2 })
  await writeFile(path, '{', 'utf8')
  await assert.rejects(() => readJson(path), /is invalid/)
})

test('3) JsonStore 默认值、保存与 update', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'harness-storage-'))
  const store = new JsonStore(join(dir, 'count.json'), { count: 0 })
  assert.deepEqual(await store.load(), { count: 0 })
  await store.update((current) => ({ count: current.count + 1 }))
  assert.deepEqual(await store.load(), { count: 1 })
  const text = await readFile(store.path, 'utf8')
  assert.match(text, /"count": 1/)
})
