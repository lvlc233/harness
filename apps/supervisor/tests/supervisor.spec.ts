import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  SupervisorError,
  bootstrapSupervisor,
  describeRelease,
  readSupervisorState,
  startSupervisor,
  writeSupervisorState,
} from '../src/supervisor.ts'
import type { ReleaseRef } from '../src/release.ts'
import type { Supervisor } from '../src/supervisor.ts'
import type { WorldRef } from '../src/state.ts'

/**
 * 取一个空闲本地端口。
 * @returns 端口。
 */
async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolvePromise) => server.listen(0, '127.0.0.1', () => resolvePromise()))
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()))
  return port
}

/** 一个 hostd 入口的行为。 */
type HostdBehavior = 'ok' | 'exit' | 'hang' | 'busy' | 'freeze-timeout'

/**
 * 生成 fixture hostd 的源码。
 * @param behavior - 行为。
 * @returns 源码。
 */
function serverSource(behavior: HostdBehavior): string {
  const header = `import { createServer } from 'node:http'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
const args = process.argv.slice(2)
const port = Number(args[args.indexOf('--port') + 1])
const home = args[args.indexOf('--home') + 1]
if (existsSync(join(home, '.fail-on-keep'))) {
  process.stderr.write('fixture hostd refuses to boot with this home\\n')
  process.exit(1)
}
`
  if (behavior === 'exit') {
    return `${header}process.stderr.write('fixture hostd refuses to boot\\n')
process.exit(1)
`
  }
  if (behavior === 'hang') {
    return `${header}process.stdout.write('fixture hostd hangs before listening\\n')
setInterval(() => {}, 1000)
`
  }
  if (behavior === 'busy') {
    return `${header}const server = createServer((request, response) => {
  if (request.url === '/api/status') {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ sessionId: 'fixture', home, accepting: false, frozen: false }))
    return
  }
  response.writeHead(404)
  response.end()
})
server.listen(port, '127.0.0.1', () => process.stdout.write('fixture hostd listening on ' + port + '\\n'))
`
  }
  if (behavior === 'freeze-timeout') {
    return `${header}const server = createServer((request, response) => {
  if (request.url === '/api/status') {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ sessionId: 'fixture', home, accepting: true, frozen: false }))
    return
  }
  if (request.url === '/api/home/freeze') {
    response.writeHead(409, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ error: { code: 'freeze-timeout', message: 'writers still active' } }))
    return
  }
  response.writeHead(404)
  response.end()
})
server.listen(port, '127.0.0.1', () => process.stdout.write('fixture hostd listening on ' + port + '\\n'))
`
  }
  return `${header}const state = { frozen: false }
const server = createServer((request, response) => {
  const send = (status, body) => {
    response.writeHead(status, { 'content-type': 'application/json' })
    response.end(JSON.stringify(body))
  }
  if (request.method === 'GET' && request.url === '/api/status') {
    send(200, { sessionId: 'fixture', home, accepting: true, frozen: state.frozen })
    return
  }
  if (request.method === 'POST' && request.url === '/api/home/freeze') {
    state.frozen = true
    send(200, { frozen: true })
    return
  }
  if (request.method === 'POST' && request.url === '/api/home/unfreeze') {
    state.frozen = false
    send(200, { frozen: false })
    return
  }
  send(404, { error: 'not found' })
})
server.listen(port, '127.0.0.1', () => process.stdout.write('fixture hostd listening on ' + port + '\\n'))
`
}

/**
 * 造一份最小的 release artifact。
 * @param releaseRoot - release 根。
 * @param name - 目录名与发布名。
 * @param behavior - hostd 入口行为。
 * @param schemaText - schema 内容；用来造 schema 不同的 artifact。
 * @returns artifact 目录。
 */
async function makeArtifact(
  releaseRoot: string,
  name: string,
  behavior: HostdBehavior,
  schemaText = '{ "schemaVersion": "fixture" }\n',
): Promise<string> {
  const directory = join(releaseRoot, name)
  await mkdir(join(directory, 'hostd'), { recursive: true })
  await mkdir(join(directory, 'shell'), { recursive: true })
  await mkdir(join(directory, 'schema'), { recursive: true })
  await writeFile(join(directory, 'shell', 'index.html'), `<div id="root">${name}</div>\n`, 'utf8')
  await writeFile(join(directory, 'schema', 'schema.json'), schemaText, 'utf8')
  await writeFile(join(directory, 'release.json'), JSON.stringify({
    name,
    hostd: 'hostd',
    hostdEntry: 'server.mjs',
    shell: 'shell',
    schema: 'schema',
    bundle: [],
    entry: 'index.html',
    buildRuntime: { node: 'fixture', tsx: 'fixture', hash: 'fixture' },
  }), 'utf8')
  await writeFile(join(directory, 'hostd', 'server.mjs'), serverSource(behavior), 'utf8')
  return directory
}

/**
 * 造临时 home、release 根与候选根。
 * @param prefix - 目录前缀。
 * @returns 目录。
 */
async function makeDirs(prefix: string): Promise<{ home: string; releaseRoot: string; candidateRoot: string }> {
  return {
    home: await mkdtemp(join(tmpdir(), `${prefix}-home-`)),
    releaseRoot: await mkdtemp(join(tmpdir(), `${prefix}-releases-`)),
    candidateRoot: await mkdtemp(join(tmpdir(), `${prefix}-candidates-`)),
  }
}

/**
 * 给 live home 放一些数据，并放锁文件证明候选复制会跳过它们。
 * @param home - home。
 */
async function seedHome(home: string): Promise<void> {
  await mkdir(join(home, 'sessions'), { recursive: true })
  await mkdir(join(home, 'records'), { recursive: true })
  await writeFile(join(home, 'sessions', 's1.jsonl'), '{"session":"s1"}\n', 'utf8')
  await writeFile(join(home, 'records', 'capabilities.jsonl'), '{"event":"capability/preview"}\n', 'utf8')
  await writeFile(join(home, 'home.lock'), '{"pid":1}\n', 'utf8')
  await writeFile(join(home, 'records', 'capabilities.lock'), '1\n', 'utf8')
}

/**
 * 建一个带 home 的 world 引用。
 * @param release - release。
 * @param home - home。
 * @param homeId - home 身份。
 * @returns world。
 */
function worldOf(release: ReleaseRef, home: string, homeId = 'fixture-home-id'): WorldRef {
  return { ...release, home, homeId }
}

/**
 * 请求控制面。
 * @param port - 控制端口。
 * @param path - 路径。
 * @param method - 方法。
 * @param body - JSON 体。
 * @returns 状态与 JSON。
 */
async function control(port: number, path: string, method: 'GET' | 'POST' = 'GET', body?: unknown): Promise<{ status: number; body: any }> {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  })
  const text = await response.text()
  let parsed: any
  try { parsed = text === '' ? undefined : JSON.parse(text) } catch { parsed = text }
  return { status: response.status, body: parsed }
}

/**
 * 读 fixture hostd 的 status。
 * @param url - hostd 根地址。
 * @returns status JSON；不可达时为 undefined。
 */
async function hostdStatus(url: string): Promise<any | undefined> {
  try {
    return await (await fetch(`${url}/api/status`, { signal: AbortSignal.timeout(1_000) })).json()
  } catch {
    return undefined
  }
}

/**
 * 起一个 supervisor，带保底关闭。
 * @param options - 启动参数。
 * @returns supervisor 与控制端口。
 */
async function launch(options: {
  home: string
  releaseRoot: string
  candidateRoot: string
  bootTimeoutMs?: number
}): Promise<{ supervisor: Supervisor; controlPort: number; hostdPort: number; candidatePort: number }> {
  const controlPort = await freePort()
  const hostdPort = await freePort()
  const candidatePort = await freePort()
  const previewPort = await freePort()
  const supervisor = await startSupervisor({
    home: options.home,
    releaseRoot: options.releaseRoot,
    candidateRoot: options.candidateRoot,
    controlPort,
    hostdPort,
    candidatePort,
    previewPort,
    bootTimeoutMs: options.bootTimeoutMs ?? 8_000,
  })
  return { supervisor, controlPort, hostdPort, candidatePort }
}

test('candidate copies the live home, freeze blocks writes, keep switches the whole pair, rollback restores it', async () => {
  const { home, releaseRoot, candidateRoot } = await makeDirs('supervisor-a')
  const worldA = await makeArtifact(releaseRoot, 'world-a', 'ok')
  const worldB = await makeArtifact(releaseRoot, 'world-b', 'ok')
  await seedHome(home)
  await bootstrapSupervisor({ home, from: worldA, releaseRoot })
  const { supervisor, controlPort, hostdPort } = await launch({ home, releaseRoot, candidateRoot })
  try {
    const created = await control(controlPort, '/candidate', 'POST', { from: worldB })
    assert.equal(created.status, 200)
    const candidate = created.body.candidate as { id: string; home: string; release: { releaseId: string } }
    assert.ok(candidate.id)
    assert.equal(candidate.release.releaseId, (await describeRelease(worldB)).releaseId)
    // 候选 home 有 live 数据，但没有锁文件与发现文件。
    assert.equal(await readFile(join(candidate.home, 'sessions', 's1.jsonl'), 'utf8'), '{"session":"s1"}\n')
    await assert.rejects(() => readFile(join(candidate.home, 'home.lock'), 'utf8'), /ENOENT/)
    await assert.rejects(() => readFile(join(candidate.home, 'records', 'capabilities.lock'), 'utf8'), /ENOENT/)
    // live 被冻结：fixture status 报 frozen=true。
    assert.equal((await hostdStatus(`http://127.0.0.1:${hostdPort}`))?.frozen, true)
    // 候选 hostd 健康。
    const candidateStatus = await control(controlPort, '/candidate')
    assert.equal(candidateStatus.body.hostd.health, 'healthy')

    const kept = await control(controlPort, '/candidate/keep', 'POST', {})
    assert.equal(kept.status, 200)
    assert.equal(kept.body.current.home, candidate.home)
    assert.equal(kept.body.previous.home, home)
    const afterKeep = await control(controlPort, '/status')
    assert.equal(afterKeep.body.state.current.releaseId, candidate.release.releaseId)
    assert.equal(afterKeep.body.state.current.home, candidate.home)
    assert.equal(afterKeep.body.state.previous.home, home)
    assert.equal(afterKeep.body.hostd.health, 'healthy')
    // 旧 home 完整保留（rollback 的数据来源）。
    assert.equal(await readFile(join(home, 'sessions', 's1.jsonl'), 'utf8'), '{"session":"s1"}\n')
    assert.ok((afterKeep.body.state.journal as { action: string; outcome: string }[]).some((entry) => entry.action === 'keep' && entry.outcome === 'switched'))

    // rollback 需要显式确认。
    const noConfirm = await control(controlPort, '/rollback', 'POST', {})
    assert.equal(noConfirm.status, 409)
    assert.equal(noConfirm.body.error.code, 'confirmation-required')
    const rolled = await control(controlPort, '/rollback', 'POST', { confirm: true })
    assert.equal(rolled.status, 200)
    assert.equal(rolled.body.current.home, home)
    const afterRollback = await control(controlPort, '/status')
    assert.equal(afterRollback.body.state.current.home, home)
    assert.equal(afterRollback.body.state.previous.home, candidate.home)
    assert.equal(afterRollback.body.hostd.health, 'healthy')
  } finally {
    await supervisor.shutdown()
    await rm(home, { recursive: true, force: true })
    await rm(releaseRoot, { recursive: true, force: true })
    await rm(candidateRoot, { recursive: true, force: true })
  }
})

test('cancel stops the candidate, deletes its home and unfreezes the live home', async () => {
  const { home, releaseRoot, candidateRoot } = await makeDirs('supervisor-cancel')
  const worldA = await makeArtifact(releaseRoot, 'world-a', 'ok')
  const worldB = await makeArtifact(releaseRoot, 'world-b', 'ok')
  await seedHome(home)
  await bootstrapSupervisor({ home, from: worldA, releaseRoot })
  const { supervisor, controlPort, hostdPort } = await launch({ home, releaseRoot, candidateRoot })
  try {
    const created = await control(controlPort, '/candidate', 'POST', { from: worldB })
    assert.equal(created.status, 200)
    const candidateHome = created.body.candidate.home as string
    assert.equal((await hostdStatus(`http://127.0.0.1:${hostdPort}`))?.frozen, true)
    const cancelled = await control(controlPort, '/candidate/cancel', 'POST', {})
    assert.equal(cancelled.status, 200)
    assert.equal(await stat(candidateHome).then(() => 'exists').catch(() => 'gone'), 'gone')
    assert.equal((await hostdStatus(`http://127.0.0.1:${hostdPort}`))?.frozen, false)
    const status = await control(controlPort, '/status')
    assert.equal(status.body.state.candidate, undefined)
    assert.equal(status.body.state.current.home, home)
    assert.ok((status.body.state.journal as { action: string; outcome: string }[]).some((entry) => entry.action === 'cancel' && entry.outcome === 'switched'))
  } finally {
    await supervisor.shutdown()
    await rm(home, { recursive: true, force: true })
    await rm(releaseRoot, { recursive: true, force: true })
    await rm(candidateRoot, { recursive: true, force: true })
  }
})

test('candidate failures never switch: schema mismatch, busy live, freeze timeout, boot failure and copy failure', async () => {
  const { home, releaseRoot, candidateRoot } = await makeDirs('supervisor-a-fail')
  const worldA = await makeArtifact(releaseRoot, 'world-a', 'ok')
  const schemaB = await makeArtifact(releaseRoot, 'world-schema', 'ok', '{ "schemaVersion": "other" }\n')
  const worldBad = await makeArtifact(releaseRoot, 'world-bad', 'exit')
  await seedHome(home)
  await bootstrapSupervisor({ home, from: worldA, releaseRoot })
  const { supervisor, controlPort } = await launch({ home, releaseRoot, candidateRoot })
  try {
    const mismatch = await control(controlPort, '/candidate', 'POST', { from: schemaB })
    assert.notEqual(mismatch.status, 200)
    assert.equal(mismatch.body.error.code, 'schema-mismatch')
    let status = await control(controlPort, '/status')
    assert.equal(status.body.state.candidate, undefined)
    assert.equal(status.body.state.current.home, home)

    const bootFail = await control(controlPort, '/candidate', 'POST', { from: worldBad })
    assert.notEqual(bootFail.status, 200)
    assert.equal(bootFail.body.error.code, 'boot-failed')
    status = await control(controlPort, '/status')
    assert.equal(status.body.state.candidate, undefined)

    // freeze 失败：用 freeze-timeout 行为的 artifact 当 live。
    await supervisor.shutdown()
    const home2 = await mkdtemp(join(tmpdir(), 'supervisor-freeze-home-'))
    await seedHome(home2)
    await bootstrapSupervisor({ home: home2, from: await makeArtifact(releaseRoot, 'world-freeze', 'freeze-timeout'), releaseRoot })
    const second = await launch({ home: home2, releaseRoot, candidateRoot })
    try {
      const frozen = await control(second.controlPort, '/candidate', 'POST', { from: worldA })
      assert.notEqual(frozen.status, 200)
      assert.equal(frozen.body.error.code, 'freeze-failed')
      const state = await control(second.controlPort, '/status')
      assert.equal(state.body.state.candidate, undefined)
    } finally {
      await second.supervisor.shutdown()
      await rm(home2, { recursive: true, force: true })
    }

    // live 还在轮次里：候选直接拒绝，不冻结。
    const homeBusy = await mkdtemp(join(tmpdir(), 'supervisor-busy-home-'))
    await seedHome(homeBusy)
    await bootstrapSupervisor({ home: homeBusy, from: await makeArtifact(releaseRoot, 'world-busy', 'busy'), releaseRoot })
    const busy = await launch({ home: homeBusy, releaseRoot, candidateRoot })
    try {
      const refusedBusy = await control(busy.controlPort, '/candidate', 'POST', { from: worldA })
      assert.notEqual(refusedBusy.status, 200)
      assert.equal(refusedBusy.body.error.code, 'home-busy')
      const busyState = await control(busy.controlPort, '/status')
      assert.equal(busyState.body.state.candidate, undefined)
    } finally {
      await busy.supervisor.shutdown()
      await rm(homeBusy, { recursive: true, force: true })
    }

    // 复制失败：candidateRoot 指向一个文件。
    const fileRoot = join(candidateRoot, 'not-a-dir')
    await writeFile(fileRoot, 'x', 'utf8')
    const home3 = await mkdtemp(join(tmpdir(), 'supervisor-copy-home-'))
    await seedHome(home3)
    await bootstrapSupervisor({ home: home3, from: worldA, releaseRoot })
    const third = await launch({ home: home3, releaseRoot, candidateRoot: fileRoot })
    try {
      const failed = await control(third.controlPort, '/candidate', 'POST', { from: worldA })
      assert.notEqual(failed.status, 200)
      assert.equal(failed.body.error.code, 'copy-failed')
      const state = await control(third.controlPort, '/status')
      assert.equal(state.body.state.candidate, undefined)
      // 复制失败后 live 必须解冻（fixture status frozen=false）。
      assert.equal((await hostdStatus(third.supervisor.hostdUrl))?.frozen, false)
    } finally {
      await third.supervisor.shutdown()
      await rm(home3, { recursive: true, force: true })
    }
  } finally {
    await supervisor.shutdown().catch(() => undefined)
    await rm(home, { recursive: true, force: true })
    await rm(releaseRoot, { recursive: true, force: true })
    await rm(candidateRoot, { recursive: true, force: true })
  }
})

test('an incomplete candidate home is refused at keep; keep boot failure restores the pointer', async () => {
  const { home, releaseRoot, candidateRoot } = await makeDirs('supervisor-a-keepfail')
  const worldA = await makeArtifact(releaseRoot, 'world-a', 'ok')
  const worldB = await makeArtifact(releaseRoot, 'world-b', 'ok')
  await seedHome(home)
  await bootstrapSupervisor({ home, from: worldA, releaseRoot })
  const { supervisor, controlPort } = await launch({ home, releaseRoot, candidateRoot })
  try {
    // 候选 home 不完整：删掉完成标记。
    const first = await control(controlPort, '/candidate', 'POST', { from: worldB })
    assert.equal(first.status, 200)
    const firstHome = first.body.candidate.home as string
    await rm(join(firstHome, '.candidate-complete'), { force: true })
    const refused = await control(controlPort, '/candidate/keep', 'POST', {})
    assert.notEqual(refused.status, 200)
    assert.equal(refused.body.error.code, 'candidate-incomplete')
    let status = await control(controlPort, '/status')
    assert.equal(status.body.state.current.home, home)
    assert.equal(status.body.hostd.health, 'healthy')
    await control(controlPort, '/candidate/cancel', 'POST', {})

    // keep 时新 current 启动失败：在候选 home 里放失败标记，指针必须回到旧 world。
    const second = await control(controlPort, '/candidate', 'POST', { from: worldB })
    assert.equal(second.status, 200)
    const candidateHome = second.body.candidate.home as string
    await writeFile(join(candidateHome, '.fail-on-keep'), 'x', 'utf8')
    const keepFailed = await control(controlPort, '/candidate/keep', 'POST', {})
    assert.notEqual(keepFailed.status, 200)
    assert.equal(keepFailed.body.error.code, 'boot-failed')
    status = await control(controlPort, '/status')
    assert.equal(status.body.state.current.home, home)
    assert.equal(status.body.hostd.health, 'healthy')
    assert.ok((status.body.state.journal as { action: string; outcome: string }[]).some((entry) => entry.action === 'keep' && entry.outcome === 'failed'))
    await control(controlPort, '/candidate/cancel', 'POST', {})
  } finally {
    await supervisor.shutdown()
    await rm(home, { recursive: true, force: true })
    await rm(releaseRoot, { recursive: true, force: true })
    await rm(candidateRoot, { recursive: true, force: true })
  }
})

test('boot, fallback, single instance and bad state still behave', async () => {
  const { home, releaseRoot, candidateRoot } = await makeDirs('supervisor-base')
  const worldA = await makeArtifact(releaseRoot, 'world-a', 'ok')
  const worldBad = await makeArtifact(releaseRoot, 'world-bad', 'exit')
  await seedHome(home)
  await bootstrapSupervisor({ home, from: worldA, releaseRoot })
  const { supervisor, controlPort, hostdPort } = await launch({ home, releaseRoot, candidateRoot })
  try {
    const status = await control(controlPort, '/status')
    assert.equal(status.body.state.current.home, home)
    assert.equal(status.body.hostd.health, 'healthy')
    assert.equal((await hostdStatus(`http://127.0.0.1:${hostdPort}`))?.sessionId, 'fixture')
    // hostd 不写指针：state.json 在 hostd 运行期间不变。
    const before = await readFile(join(home, 'supervisor', 'state.json'), 'utf8')
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 200))
    assert.equal(await readFile(join(home, 'supervisor', 'state.json'), 'utf8'), before)
    // 同 home 第二个 supervisor 被拒。
    const lockedControl = await freePort()
    const lockedHostd = await freePort()
    const lockedCandidate = await freePort()
    await assert.rejects(
      () => startSupervisor({ home, releaseRoot, candidateRoot, controlPort: lockedControl, hostdPort: lockedHostd, candidatePort: lockedCandidate, bootTimeoutMs: 1_000 }),
      (error: unknown) => {
        assert.ok(error instanceof SupervisorError)
        assert.equal(error.code, 'supervisor-locked')
        return true
      },
    )
  } finally {
    await supervisor.shutdown()
  }

  // fallback：current 是坏 artifact，previous 是好的。
  const state = await readSupervisorState(home)
  const badRef = await describeRelease(worldBad)
  await writeSupervisorState(home, {
    ...state!,
    current: worldOf(badRef, home, 'bad-home'),
    previous: worldOf(await describeRelease(worldA), home, 'good-home'),
  })
  const fallback = await launch({ home, releaseRoot, candidateRoot, bootTimeoutMs: 2_000 })
  try {
    const status = await control(fallback.controlPort, '/status')
    assert.equal(status.body.state.current.home, home)
    assert.ok((status.body.state.journal as { action: string; outcome: string }[]).some((entry) => entry.action === 'fallback' && entry.outcome === 'switched'))
  } finally {
    await fallback.supervisor.shutdown()
  }

  // 坏 state.json 明确失败。
  await writeFile(join(home, 'supervisor', 'state.json'), '{not json', 'utf8')
  const badControl = await freePort()
  const badHostd = await freePort()
  const badCandidate = await freePort()
  await assert.rejects(
    () => startSupervisor({ home, releaseRoot, candidateRoot, controlPort: badControl, hostdPort: badHostd, candidatePort: badCandidate, bootTimeoutMs: 1_000 }),
    (error: unknown) => {
      assert.ok(error instanceof SupervisorError)
      assert.equal(error.code, 'state-invalid')
      return true
    },
  )
  await rm(home, { recursive: true, force: true })
  await rm(releaseRoot, { recursive: true, force: true })
  await rm(candidateRoot, { recursive: true, force: true })
})
