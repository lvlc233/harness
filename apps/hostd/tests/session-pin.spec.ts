/**
 * 会话 pin 的持久化契约：`POST /api/session/mode`（带 pin）与 `POST /api/session/pin`
 * 是两个入口，必须写同一份会话头、读回同样的结果。
 *
 * 回归点：同模式 + `pin:true` 曾经只回 `pinnedMode` 不落盘（SessionHost 同模式分支
 * 提前返回、跳过 commit），导致随后 `GET /api/session` 读不到、重启也丢。
 *
 * 用真实 hostd：断言 API 响应、`GET /api/session`、会话文件头的 JSON、以及重启后
 * （显式恢复同一个 sessionId）读回的值。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startHostd } from '../src/hostd.ts'
import type { Hostd } from '../src/hostd.ts'

/**
 * 发一个 JSON 请求。
 * @param base - 根地址。
 * @param path - 路径。
 * @param init - 方法/请求体。
 * @returns 状态码与 JSON 体。
 */
async function call(
  base: string,
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<{ status: number; body: any }> {
  const response = await fetch(base + path, {
    method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
    ...(init.body === undefined
      ? {}
      : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(init.body) }),
  })
  const text = await response.text()
  let body: any
  try { body = text === '' ? undefined : JSON.parse(text) } catch { body = text }
  return { status: response.status, body }
}

/**
 * 起一个 hostd。
 * @param home - harness home。
 * @param cwd - 工作目录。
 * @returns 宿主与关闭函数。
 */
async function boot(home: string, cwd: string): Promise<Hostd> {
  return await startHostd({ port: 0, home, cwd })
}

/**
 * 在新起的 hostd 上重新打开一个已保存会话（相当于客户端重载后切回该会话）。
 * @param host - 宿主。
 * @param sessionId - 会话 id。
 */
async function reopen(host: Hostd, sessionId: string): Promise<void> {
  const switched = await call(host.url, '/api/session', { body: { sessionId } })
  assert.equal(switched.status, 200, JSON.stringify(switched.body))
  assert.equal(switched.body.sessionId, sessionId)
}

/**
 * 读会话文件头的 `session` 段。
 * @param home - harness home。
 * @param sessionId - 会话 id。
 * @returns 会话头里的元数据。
 */
async function readHeader(home: string, sessionId: string): Promise<Record<string, unknown>> {
  const text = await readFile(join(home, 'sessions', `${sessionId}.jsonl`), 'utf8')
  const header = JSON.parse(text.split('\n')[0] ?? '{}') as { session?: Record<string, unknown> }
  return header.session ?? {}
}

/**
 * 造一个临时 home + cwd。
 * @param prefix - 目录前缀。
 * @returns 两个目录。
 */
async function makeDirs(prefix: string): Promise<{ home: string; cwd: string }> {
  return {
    home: await mkdtemp(join(tmpdir(), `${prefix}-home-`)),
    cwd: await mkdtemp(join(tmpdir(), `${prefix}-cwd-`)),
  }
}

/**
 * 挑一个与当前不同的内置模式。
 * @param current - 当前模式 id。
 * @returns 另一个模式 id。
 */
function otherMode(current: string): string {
  return current === 'chat' ? 'react' : 'chat'
}

test('1) 同模式 + pin:true 落盘：GET 立即可读、文件头有、重启后仍在', async () => {
  const { home, cwd } = await makeDirs('hostd-pin-same')
  let host: Hostd | undefined
  let restarted: Hostd | undefined
  try {
    host = await boot(home, cwd)
    const before = await call(host.url, '/api/session')
    assert.equal(before.status, 200)
    const sessionId = before.body.sessionId as string
    const mode = before.body.mode as string
    assert.equal(before.body.pinnedMode, undefined)

    // 同模式 + pin:true：这就是之前不落盘的路径。
    const pinned = await call(host.url, '/api/session/mode', { body: { mode, pin: true } })
    assert.equal(pinned.status, 200, JSON.stringify(pinned.body))
    assert.equal(pinned.body.mode, mode)
    assert.equal(pinned.body.pinnedMode, mode)

    const after = await call(host.url, '/api/session')
    assert.equal(after.body.pinnedMode, mode, 'GET /api/session 必须立刻读到同一个 pin')
    const header = await readHeader(home, sessionId)
    assert.equal(header.pinnedMode, mode, '会话头必须真的写了 pinnedMode')
    assert.equal(header.mode, mode)

    await host.close()
    host = undefined

    // 重载：同一个 home 起新 hostd，再切回同一个会话。
    restarted = await boot(home, cwd)
    await reopen(restarted, sessionId)
    const reloaded = await call(restarted.url, '/api/session')
    assert.equal(reloaded.body.sessionId, sessionId)
    assert.equal(reloaded.body.pinnedMode, mode, '重启后 pin 仍在')
  } finally {
    await restarted?.close().catch(() => undefined)
    await host?.close().catch(() => undefined)
    await rm(home, { recursive: true, force: true })
    await rm(cwd, { recursive: true, force: true })
  }
})

test('2) 同模式 + pin:false 不清已有 pin；不同模式 + pin:true 仍然切换并固定新方式', async () => {
  const { home, cwd } = await makeDirs('hostd-pin-keep')
  let host: Hostd | undefined
  let switched: Hostd | undefined
  try {
    host = await boot(home, cwd)
    const session = await call(host.url, '/api/session')
    const sessionId = session.body.sessionId as string
    const mode = session.body.mode as string
    const target = otherMode(mode)

    assert.equal((await call(host.url, '/api/session/mode', { body: { mode, pin: true } })).status, 200)
    // pin:false 只表示“这次不要新增固定”，不是“取消固定”。
    const kept = await call(host.url, '/api/session/mode', { body: { mode, pin: false } })
    assert.equal(kept.status, 200)
    assert.equal(kept.body.pinnedMode, mode, 'pin:false 不得清掉已有 pin')
    assert.equal((await readHeader(home, sessionId)).pinnedMode, mode)

    // 不同模式 + pin:true：harness 重建，模式与 pin 一起切换。
    const switchedResult = await call(host.url, '/api/session/mode', { body: { mode: target, pin: true } })
    assert.equal(switchedResult.status, 200, JSON.stringify(switchedResult.body))
    assert.equal(switchedResult.body.mode, target)
    assert.equal(switchedResult.body.pinnedMode, target)
    const afterSwitch = await call(host.url, '/api/session')
    assert.equal(afterSwitch.body.sessionId, sessionId)
    assert.equal(afterSwitch.body.mode, target)
    assert.equal(afterSwitch.body.pinnedMode, target)
    const header = await readHeader(home, sessionId)
    assert.equal(header.mode, target)
    assert.equal(header.pinnedMode, target)

    // 重载后仍是新方式 + 新 pin。
    await host.close()
    host = undefined
    switched = await boot(home, cwd)
    await reopen(switched, sessionId)
    const reloaded = await call(switched.url, '/api/session')
    assert.equal(reloaded.body.mode, target)
    assert.equal(reloaded.body.pinnedMode, target)
  } finally {
    await switched?.close().catch(() => undefined)
    await host?.close().catch(() => undefined)
    await rm(home, { recursive: true, force: true })
    await rm(cwd, { recursive: true, force: true })
  }
})

test('3) /api/session/pin 与 mode+pin 两个入口行为一致；null 清除只清 pin', async () => {
  const { home, cwd } = await makeDirs('hostd-pin-entries')
  let host: Hostd | undefined
  try {
    host = await boot(home, cwd)
    const session = await call(host.url, '/api/session')
    const sessionId = session.body.sessionId as string
    const mode = session.body.mode as string

    // 入口 A：POST /api/session/pin（固定成当前模式）。
    const viaPin = await call(host.url, '/api/session/pin', { body: { mode } })
    assert.equal(viaPin.status, 200, JSON.stringify(viaPin.body))
    assert.equal(viaPin.body.pinnedMode, mode)
    assert.equal((await call(host.url, '/api/session')).body.pinnedMode, mode)
    assert.equal((await readHeader(home, sessionId)).pinnedMode, mode)

    // 入口 B：POST /api/session/mode（同模式 + pin）。两边结果必须一致。
    const viaMode = await call(host.url, '/api/session/mode', { body: { mode, pin: true } })
    assert.equal(viaMode.status, 200)
    assert.equal(viaMode.body.pinnedMode, viaPin.body.pinnedMode)
    const header = await readHeader(home, sessionId)
    assert.equal(header.mode, mode)
    assert.equal(header.pinnedMode, mode)

    // 清除：只清 pin，模式不动。
    const cleared = await call(host.url, '/api/session/pin', { body: { mode: null } })
    assert.equal(cleared.status, 200)
    assert.equal(cleared.body.pinnedMode, undefined)
    const afterClear = await call(host.url, '/api/session')
    assert.equal(afterClear.body.mode, mode)
    assert.equal(afterClear.body.pinnedMode, undefined)
    const clearedHeader = await readHeader(home, sessionId)
    assert.equal(clearedHeader.mode, mode)
    assert.equal(clearedHeader.pinnedMode, undefined)
  } finally {
    await host?.close().catch(() => undefined)
    await rm(home, { recursive: true, force: true })
    await rm(cwd, { recursive: true, force: true })
  }
})
