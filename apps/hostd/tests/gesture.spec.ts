import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { startHostd } from '../src/hostd.ts'
import type { Hostd } from '../src/hostd.ts'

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
 * 发一个 JSON 请求。
 * @param base - 根地址。
 * @param path - 路径。
 * @param init - 方法/请求体。
 * @returns 状态码与 JSON。
 */
async function call(base: string, path: string, init: { method?: string; body?: unknown } = {}): Promise<{ status: number; body: any }> {
  const response = await fetch(base + path, {
    method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
    ...(init.body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(init.body) }),
  })
  const text = await response.text()
  let body: any
  try { body = text === '' ? undefined : JSON.parse(text) } catch { body = text }
  return { status: response.status, body }
}

test('keep needs a host-issued gesture token; --yes and body actor cannot substitute', async () => {
  const { home, cwd } = await makeDirs('hostd-gesture')
  let host: Hostd | undefined
  try {
    // 关键：宿主以 --yes 自动放行 shell 命令；它不能代替 capability 的用户手势。
    host = await startHostd({ port: 0, home, cwd, yes: true })
    const base = host.url
    const status = (await call(base, '/api/status')).body as { sessionId: string }
    const recordId = status.sessionId
    await call(base, '/api/capability/attach', { body: { holderId: 'studio:test' } })
    const preview = await call(base, '/api/capability/preview', {
      body: { capabilityId: 'harness.notes', holderId: 'studio:test', scope: 'conversation', target: recordId, createdBy: 'user' },
    })
    const activationId = preview.body.activation.id as string

    // 无 token：即使 body 里写 actor=user、即使宿主开了 --yes，也不能保留。
    const noToken = await call(base, '/api/capability/keep', { body: { id: activationId, actor: 'user', origin: 'explicit' } })
    assert.equal(noToken.status, 403)
    assert.equal(noToken.body.error.code, 'gesture-required')

    // 签发手势不接受 body 自报的 actor：agent 不能靠写一个字段签出凭证。
    const agentGesture = await call(base, '/api/capability/gesture', {
      body: { kind: 'keep', recordId, activationId, actor: 'agent' },
    })
    assert.equal(agentGesture.status, 400)
    assert.equal(agentGesture.body.error.code, 'invalid-request')

    const gesture = await call(base, '/api/capability/gesture', { body: { kind: 'keep', recordId, activationId } })
    assert.equal(gesture.status, 200)
    assert.match(gesture.body.gesture.token, /^[0-9a-f-]{36}$/)
    assert.equal(gesture.body.gesture.expiresAt > gesture.body.gesture.issuedAt, true)

    const kept = await call(base, '/api/capability/keep', { body: { id: activationId, token: gesture.body.gesture.token } })
    assert.equal(kept.status, 200)
    assert.equal(kept.body.activation.status, 'active')
    assert.equal(kept.body.activation.leaseEnd.actor, 'user')

    // 重放：同一个 token 不能第二次保留。
    const replay = await call(base, '/api/capability/keep', { body: { id: activationId, token: gesture.body.gesture.token } })
    assert.equal(replay.status, 403)
    assert.equal(replay.body.error.code, 'gesture-required')
  } finally {
    await host?.close()
    await rm(home, { recursive: true, force: true })
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a confirm gesture is bound to one activation, action and args', async () => {
  const { home, cwd } = await makeDirs('hostd-confirm')
  let host: Hostd | undefined
  try {
    host = await startHostd({ port: 0, home, cwd, yes: true })
    const base = host.url
    const recordId = ((await call(base, '/api/status')).body as { sessionId: string }).sessionId
    await call(base, '/api/capability/attach', { body: { holderId: 'studio:test' } })
    const preview = await call(base, '/api/capability/preview', {
      body: { capabilityId: 'harness.notes', holderId: 'studio:test', scope: 'conversation', target: recordId, createdBy: 'user' },
    })
    const activationA = preview.body.activation.id as string
    const keepGesture = await call(base, '/api/capability/gesture', { body: { kind: 'keep', recordId, activationId: activationA } })
    await call(base, '/api/capability/keep', { body: { id: activationA, token: keepGesture.body.gesture.token } })

    // 第二条激活（另一个 capability 的 trial 不需要，同一 notes 的 B 试用可以当 B）。
    const previewB = await call(base, '/api/capability/preview', {
      body: { capabilityId: 'harness.notes', holderId: 'studio:test', scope: 'conversation', target: recordId, createdBy: 'agent' },
    })
    const activationB = previewB.body.activation.id as string

    const invoke = await call(base, '/api/capability/invoke', {
      body: { activationId: activationA, actionId: 'harness.notes.remove', args: { id: 'note-1' } },
    })
    assert.equal(invoke.body.receipt.status, 'confirmation_required')
    const promptToken = invoke.body.receipt.confirmation.token as string

    // 换参数签不出来。
    const wrongArgs = await call(base, '/api/capability/gesture', {
      body: { kind: 'confirm', recordId, activationId: activationA, actionId: 'harness.notes.remove', args: { id: 'note-2' }, promptToken },
    })
    assert.equal(wrongArgs.status, 403)
    assert.equal(wrongArgs.body.error.code, 'gesture-args-mismatch')

    const gesture = await call(base, '/api/capability/gesture', {
      body: { kind: 'confirm', recordId, activationId: activationA, actionId: 'harness.notes.remove', args: { id: 'note-1' }, promptToken },
    })
    assert.equal(gesture.status, 200)
    const confirmToken = gesture.body.gesture.token as string

    // A 的 token 配 B 的 activation：必须失败，且不能执行 A 记到 B。
    const crossActivation = await call(base, '/api/capability/confirm', {
      body: { token: confirmToken, activationId: activationB },
    })
    assert.equal(crossActivation.status, 403)
    assert.equal(crossActivation.body.error.code, 'gesture-activation-mismatch')

    // pending 仍然可以由正确的手势执行（绑定不符没有烧掉 prompt）。
    const confirmed = await call(base, '/api/capability/confirm', { body: { token: confirmToken } })
    assert.equal(confirmed.status, 200)
    assert.equal(confirmed.body.receipt.status, 'done')
    assert.equal(confirmed.body.receipt.actionId, 'harness.notes.remove')

    // 确认 token 一次性。
    const replay = await call(base, '/api/capability/confirm', { body: { token: confirmToken } })
    assert.equal(replay.status, 403)
    assert.equal(replay.body.error.code, 'gesture-required')
  } finally {
    await host?.close()
    await rm(home, { recursive: true, force: true })
    await rm(cwd, { recursive: true, force: true })
  }
})

test('hostd exposes SSE hello with type/time, self description and holder heartbeat', async () => {
  const { home, cwd } = await makeDirs('hostd-info')
  let host: Hostd | undefined
  try {
    host = await startHostd({ port: 0, home, cwd })
    const base = host.url
    const info = await call(base, '/api/hostd')
    assert.equal(info.status, 200)
    assert.equal(info.body.url, host.url)
    assert.equal(typeof info.body.pid, 'number')
    assert.equal(info.body.home, home)

    await call(base, '/api/capability/attach', { body: { holderId: 'studio:test' } })
    const beat = await call(base, '/api/capability/heartbeat', { body: { holderId: 'studio:test' } })
    assert.equal(beat.status, 200)
    assert.equal(typeof beat.body.serverTime, 'number')
    const unknownBeat = await call(base, '/api/capability/heartbeat', { body: { holderId: 'studio:ghost' } })
    assert.equal(unknownBeat.status, 409)
    assert.equal(unknownBeat.body.error.code, 'holder-not-attached')

    // SSE 第一帧是带 type/time 的 hello，不是裸 seq。
    const controller = new AbortController()
    const stream = await fetch(`${base}/api/capability/events`, { signal: controller.signal })
    assert.equal(stream.status, 200)
    const reader = stream.body!.getReader()
    const decoder = new TextDecoder()
    let text = ''
    while (!text.includes('\n\n')) {
      const { value, done } = await reader.read()
      if (done) break
      text += decoder.decode(value, { stream: true })
    }
    controller.abort()
    const hello = text.split('\n\n')[0]!.split('\n').find((line) => line.startsWith('data:'))!
    const payload = JSON.parse(hello.slice(5).trim()) as { type: string; seq: number; time: number }
    assert.equal(payload.type, 'hello')
    assert.equal(typeof payload.seq, 'number')
    assert.equal(typeof payload.time, 'number')
  } finally {
    await host?.close()
    await rm(home, { recursive: true, force: true })
    await rm(cwd, { recursive: true, force: true })
  }
})
