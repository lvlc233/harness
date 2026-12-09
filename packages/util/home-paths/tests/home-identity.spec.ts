/**
 * home.json 身份的契约测试：新建、幂等、并发、坏 JSON 与各字段校验。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  HOME_IDENTITY_FILE,
  ensureHomeIdentity,
  readHomeIdentity,
} from '../src/index.ts'

/** 临时 home 目录。 */
async function tempHome(prefix: string): Promise<string> {
  return await mkdtemp(join(tmpdir(), prefix))
}

/** randomUUID() 产出的 RFC 4122 v4。 */
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

test('1) 文件不存在时 readHomeIdentity 返回 undefined，ensure 写入 uuid 身份', async () => {
  const home = await tempHome('home-identity-new-')
  assert.equal(await readHomeIdentity(home), undefined)

  const identity = await ensureHomeIdentity(home)
  assert.equal(identity.format, 'harness.home/1')
  assert.match(identity.homeId, UUID_V4)
  assert.equal(typeof identity.createdAt, 'number')
  assert.ok(Number.isFinite(identity.createdAt))
  assert.ok(Object.isFrozen(identity))

  // 落盘的是同一份内容，结尾换行。
  const raw = await readFile(join(home, HOME_IDENTITY_FILE), 'utf8')
  assert.equal(raw, `${JSON.stringify(identity)}\n`)

  const read = await readHomeIdentity(home)
  assert.deepEqual(read, identity)
  assert.ok(Object.isFrozen(read))
})

test('2) 重复调用幂等：同一个 homeId，createdAt 不被重写', async () => {
  const home = await tempHome('home-identity-again-')
  const first = await ensureHomeIdentity(home)
  const rawFirst = await readFile(join(home, HOME_IDENTITY_FILE), 'utf8')

  const second = await ensureHomeIdentity(home)
  const rawSecond = await readFile(join(home, HOME_IDENTITY_FILE), 'utf8')

  assert.equal(second.homeId, first.homeId)
  assert.equal(second.createdAt, first.createdAt)
  assert.equal(rawSecond, rawFirst)
})

test('3) 两个并发 ensure 拿到同一个 homeId', async () => {
  const home = await tempHome('home-identity-race-')
  const [first, second] = await Promise.all([
    ensureHomeIdentity(home),
    ensureHomeIdentity(home),
  ])
  assert.equal(first.homeId, second.homeId)
  assert.equal(first.createdAt, second.createdAt)
})

test('4) 坏 JSON 抛错，错误信息带文件路径', async () => {
  const home = await tempHome('home-identity-bad-json-')
  const file = join(home, HOME_IDENTITY_FILE)
  await mkdir(home, { recursive: true })
  await writeFile(file, '{ not json', 'utf8')

  for (const run of [
    () => readHomeIdentity(home),
    () => ensureHomeIdentity(home),
  ]) {
    await assert.rejects(run, (error: unknown) => {
      assert.ok(error instanceof Error)
      assert.ok(error.message.includes(file), `错误信息应含 ${file}：${error.message}`)
      return true
    })
  }
})

test('5) 未知 format 抛错', async () => {
  const home = await tempHome('home-identity-format-')
  const file = join(home, HOME_IDENTITY_FILE)
  await writeFile(
    file,
    `${JSON.stringify({ format: 'harness.home/2', homeId: 'x', createdAt: 1 })}\n`,
    'utf8',
  )

  await assert.rejects(() => ensureHomeIdentity(home), (error: unknown) => {
    assert.ok(error instanceof Error)
    assert.ok(error.message.includes(file), `错误信息应含 ${file}：${error.message}`)
    return true
  })
})

test('6) 缺 homeId 或 createdAt 抛错', async () => {
  const noId = await tempHome('home-identity-no-id-')
  const noIdFile = join(noId, HOME_IDENTITY_FILE)
  await writeFile(noIdFile, `${JSON.stringify({ format: 'harness.home/1', createdAt: 1 })}\n`, 'utf8')
  await assert.rejects(() => readHomeIdentity(noId), (error: unknown) => {
    assert.ok(error instanceof Error)
    assert.ok(error.message.includes(noIdFile), `错误信息应含 ${noIdFile}：${error.message}`)
    return true
  })

  const noCreatedAt = await tempHome('home-identity-no-created-')
  const noCreatedAtFile = join(noCreatedAt, HOME_IDENTITY_FILE)
  await writeFile(noCreatedAtFile, `${JSON.stringify({ format: 'harness.home/1', homeId: 'x' })}\n`, 'utf8')
  await assert.rejects(() => readHomeIdentity(noCreatedAt), (error: unknown) => {
    assert.ok(error instanceof Error)
    assert.ok(error.message.includes(noCreatedAtFile), `错误信息应含 ${noCreatedAtFile}：${error.message}`)
    return true
  })
})
