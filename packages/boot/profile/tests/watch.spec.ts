/**
 * `watchProfile()` 的契约测试：真实 fs + 临时目录，覆盖写入回调、同内容不回调、
 * stop 幂等、文件/目录稍后创建、读取失败时仍回调。全部用 5s 上限，不挂死。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { watchProfile } from '../src/index.ts'

/**
 * 等待一段时间。
 * @param ms - 毫秒。
 * @returns 定时器到期后 resolve。
 */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

/**
 * 轮询等待一个条件成立。
 * @param check - 条件。
 * @param timeoutMs - 上限。
 * @returns 超时前成立时为 true。
 */
async function waitUntil(check: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return true
    await delay(25)
  }
  return check()
}

/**
 * 算文本的 sha1，与 watchProfile 的 revision 对齐。
 * @param text - 文本。
 * @returns 40 位十六进制摘要。
 */
function hashOf(text: string): string {
  return createHash('sha1').update(text, 'utf8').digest('hex')
}

/**
 * 原子替换文件内容：先写临时文件再 rename，避免 watcher 看到半截内容。
 * @param file - 目标文件。
 * @param content - 新内容。
 */
async function replaceFile(file: string, content: string): Promise<void> {
  const temp = `${file}.${process.pid}.tmp`
  await writeFile(temp, content, 'utf8')
  await rename(temp, file)
}

/**
 * 建一个临时目录。
 * @returns 目录路径。
 */
async function tempDir(): Promise<string> {
  return await mkdtemp(join(tmpdir(), 'harness-watch-'))
}

test('1) 写 profile.json 回调一次，revision 是内容 sha1', async () => {
  const dir = await tempDir()
  const file = join(dir, 'profile.json')
  const initial = '{"rows":[]}'
  await writeFile(file, initial, 'utf8')
  const revisions: string[] = []
  const stop = watchProfile(dir, (event) => revisions.push(event.revision), { debounceMs: 40, pollMs: 100 })
  try {
    const next = '{"rows":[{"id":"memory","disabled":true}]}'
    await replaceFile(file, next)
    assert.ok(await waitUntil(() => revisions.length > 0, 5000), '5s 内没有收到 watchProfile 回调')
    // 一次写入的去抖窗口结束后不应再来一次。
    await delay(300)
    assert.equal(revisions.length, 1)
    assert.equal(revisions[0], hashOf(next))
    assert.notEqual(revisions[0], hashOf(initial))
  } finally {
    stop()
  }
})

test('2) 同内容重写不回调', async () => {
  const dir = await tempDir()
  const file = join(dir, 'profile.json')
  const content = '{"rows":[{"id":"team","config":{"enabled":false}}]}'
  await writeFile(file, content, 'utf8')
  const revisions: string[] = []
  const stop = watchProfile(dir, (event) => revisions.push(event.revision), { debounceMs: 40, pollMs: 100 })
  try {
    // 让启动时那次基准调度先跑完；内容没变，本来也不会回调。
    await delay(150)
    await replaceFile(file, content)
    await delay(600)
    assert.deepEqual(revisions, [])
  } finally {
    stop()
  }
})

test('3) stop 幂等，停止后写入不再回调', async () => {
  const dir = await tempDir()
  const file = join(dir, 'profile.json')
  await writeFile(file, '{"rows":[]}', 'utf8')
  const revisions: string[] = []
  const stop = watchProfile(dir, (event) => revisions.push(event.revision), { debounceMs: 40, pollMs: 100 })
  stop()
  stop()
  await replaceFile(file, '{"rows":[{"id":"memory","disabled":true}]}')
  await delay(600)
  assert.deepEqual(revisions, [])
})

test('4) 文件与目录都不存在时监听，创建后回调', async () => {
  const home = await tempDir()
  const dir = join(home, 'profiles', 'later')
  const revisions: string[] = []
  const stop = watchProfile(dir, (event) => revisions.push(event.revision), { debounceMs: 40, pollMs: 100 })
  try {
    await delay(120)
    await mkdir(dir, { recursive: true })
    const content = '{"rows":[]}'
    await writeFile(join(dir, 'profile.json'), content, 'utf8')
    assert.ok(await waitUntil(() => revisions.length > 0, 5000), '5s 内没有收到创建后的回调')
    assert.equal(revisions[0], hashOf(content))
  } finally {
    stop()
  }
})

test('5) 读取失败（删除）也回调，恢复后 revision 回到内容摘要', async () => {
  const dir = await tempDir()
  const file = join(dir, 'profile.json')
  const content = '{"rows":[]}'
  await writeFile(file, content, 'utf8')
  const revisions: string[] = []
  const stop = watchProfile(dir, (event) => revisions.push(event.revision), { debounceMs: 40, pollMs: 100 })
  try {
    await rm(file)
    assert.ok(await waitUntil(() => revisions.length > 0, 5000), '5s 内没有收到删除后的回调')
    assert.match(revisions[0]!, /^[0-9a-f]{40}$/)
    assert.notEqual(revisions[0], hashOf(content))

    const restored = '{"rows":[{"id":"goal","disabled":true}]}'
    await writeFile(file, restored, 'utf8')
    assert.ok(
      await waitUntil(() => revisions.length > 1, 5000),
      '5s 内没有收到恢复后的回调',
    )
    assert.equal(revisions.at(-1), hashOf(restored))
  } finally {
    stop()
  }
})
