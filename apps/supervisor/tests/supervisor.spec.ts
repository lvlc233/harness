import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createServer } from 'node:net'
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { ensureHomeIdentity, readHomeIdentity } from '@new-harness/home-paths'
import {
  SupervisorError,
  bootstrapSupervisor,
  describeRelease,
  readSupervisorState,
  startSupervisor,
  writeSupervisorState,
} from '../src/supervisor.ts'
import type { Supervisor } from '../src/supervisor.ts'
import { KeepGateError } from '../src/gate.ts'
import type { KeepGate } from '../src/gate.ts'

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

const run = promisify(execFile)

/**
 * 跑一次 git。
 * @param args - 参数。
 * @param cwd - 仓库目录。
 * @returns 标准输出。
 */
async function git(args: readonly string[], cwd: string): Promise<string> {
  const { stdout } = await run('git', ['-C', cwd, ...args], { maxBuffer: 16 * 1024 * 1024, windowsHide: true })
  return stdout
}

/**
 * 造一个临时 git 仓库，带一条空提交。
 * @returns 仓库目录。
 */
async function makeRepo(): Promise<string> {
  const repo = await mkdtemp(join(tmpdir(), 'supervisor-repo-'))
  await git(['init', '-q'], repo)
  await git(['config', 'user.email', 'worker@example.com'], repo)
  await git(['config', 'user.name', 'worker'], repo)
  await git(['config', 'core.autocrlf', 'false'], repo)
  await writeFile(join(repo, '.gitignore'), 'node_modules/\ndist/\n', 'utf8')
  await git(['add', '-A'], repo)
  await git(['commit', '-q', '-m', 'init'], repo)
  return repo
}

/**
 * 造一条空提交，作为候选 artifact 的源码来源。
 * @param repo - 仓库目录。
 * @returns 提交 sha。
 */
async function stageCommit(repo: string): Promise<string> {
  await git(['commit', '-q', '--allow-empty', '-m', 'candidate artifact'], repo)
  return (await git(['rev-parse', 'HEAD'], repo)).trim()
}

/** 一个 hostd 入口的行为。 */
type HostdBehavior = 'ok' | 'exit' | 'hang'

/**
 * 生成 fixture hostd 的源码。
 *
 * boot 失败由候选 artifact 根上的 `.fail-on-keep` 触发；它不在 release.json 声明的
 * 内容目录里，因此不会改变 releaseId。
 * @param behavior - 行为。
 * @returns 源码。
 */
function serverSource(behavior: HostdBehavior): string {
  const header = `import { createServer } from 'node:http'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
const args = process.argv.slice(2)
const port = Number(args[args.indexOf('--port') + 1])
const home = args[args.indexOf('--home') + 1]
const artifactRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
if (existsSync(join(artifactRoot, '.fail-on-keep'))) {
  process.stderr.write('fixture hostd refuses to boot with this artifact marker\\n')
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
  return `${header}const server = createServer((request, response) => {
  const send = (status, body) => {
    response.writeHead(status, { 'content-type': 'application/json' })
    response.end(JSON.stringify(body))
  }
  if (request.method === 'GET' && request.url === '/api/status') {
    send(200, { sessionId: 'fixture', home, accepting: true })
    return
  }
  if (request.method === 'GET' && request.url === '/api/sessions') { send(200, { sessions: [] }); return }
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
 * 造临时 home、release 根与候选根；home 带 home.json 身份。
 * @param prefix - 目录前缀。
 * @returns 目录。
 */
async function makeDirs(prefix: string): Promise<{ home: string; releaseRoot: string; candidateRoot: string }> {
  const home = await mkdtemp(join(tmpdir(), `${prefix}-home-`))
  await ensureHomeIdentity(home)
  return {
    home,
    releaseRoot: await mkdtemp(join(tmpdir(), `${prefix}-releases-`)),
    candidateRoot: await mkdtemp(join(tmpdir(), `${prefix}-candidates-`)),
  }
}

/**
 * 给 live home 放一点数据；不再有复制/冻结，这些文件只用来证明 live 不动。
 * @param home - home。
 */
async function seedHome(home: string): Promise<void> {
  await ensureHomeIdentity(home)
  await mkdir(join(home, 'sessions'), { recursive: true })
  await mkdir(join(home, 'records'), { recursive: true })
  await writeFile(join(home, 'sessions', 's1.jsonl'), '{"session":"s1"}\n', 'utf8')
  await writeFile(join(home, 'records', 'capabilities.jsonl'), '{"event":"capability/preview"}\n', 'utf8')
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
 * @returns status JSON。
 */
async function hostdStatus(url: string): Promise<Record<string, unknown>> {
  const response = await fetch(`${url}/api/status`, { signal: AbortSignal.timeout(1_000) })
  assert.equal(response.ok, true, `hostd at ${url} is not healthy`)
  return await response.json() as Record<string, unknown>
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
  repo: string
  bootTimeoutMs?: number
  keepGate?: KeepGate
}): Promise<{ supervisor: Supervisor; controlPort: number; hostdPort: number; candidatePort: number }> {
  const controlPort = await freePort()
  const hostdPort = await freePort()
  const candidatePort = await freePort()
  const previewPort = await freePort()
  const supervisor = await startSupervisor({
    home: options.home,
    releaseRoot: options.releaseRoot,
    candidateRoot: options.candidateRoot,
    repo: options.repo,
    // 这些用例验证指针与源码落回，不验证门槛内容；门槛由默认实现自己的用例覆盖。
    keepGate: options.keepGate ?? (async () => []),
    controlPort,
    hostdPort,
    candidatePort,
    previewPort,
    bootTimeoutMs: options.bootTimeoutMs ?? 8_000,
  })
  return { supervisor, controlPort, hostdPort, candidatePort }
}

/**
 * 断言一个路径已经不存在。
 * @param path - 路径。
 */
async function assertGone(path: string): Promise<void> {
  assert.equal(await stat(path).then(() => 'exists').catch(() => 'gone'), 'gone')
}

test('bootstrap writes the home identity and refuses a second world pointer', async () => {
  const home = await mkdtemp(join(tmpdir(), 'supervisor-bootstrap-home-'))
  const releaseRoot = await mkdtemp(join(tmpdir(), 'supervisor-bootstrap-releases-'))
  const world = await makeArtifact(releaseRoot, 'world-bootstrap', 'ok')
  assert.equal(await readHomeIdentity(home), undefined)
  const state = await bootstrapSupervisor({ home, from: world, releaseRoot })
  const identity = await readHomeIdentity(home)
  assert.equal(identity?.format, 'harness.home/1')
  assert.equal(state.current?.releaseId, (await describeRelease(world)).releaseId)
  await assert.rejects(
    () => bootstrapSupervisor({ home, from: world, releaseRoot }),
    /already exists/,
  )
})

test('boot keeps the source commit on the world pointer', async () => {
  const { home, releaseRoot, candidateRoot } = await makeDirs('supervisor-commit')
  const repo = await makeRepo()
  const world = await makeArtifact(releaseRoot, 'world-commit', 'ok')
  const sourceCommit = 'c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00'
  await bootstrapSupervisor({ home, from: world, releaseRoot, sourceCommit })
  const booted = await launch({ home, releaseRoot, candidateRoot, repo })
  try {
    // 启动会按 artifact 字节重写世界指针；来源提交不是字节里的东西，必须原样留着。
    assert.equal((await readSupervisorState(home))?.current?.sourceCommit, sourceCommit)
  } finally {
    await booted.supervisor.shutdown()
  }
  assert.equal((await readSupervisorState(home))?.current?.sourceCommit, sourceCommit)
})

test('world candidate runs on an empty scratch home; keep switches the artifact only; rollback returns the previous release', async () => {
  const { home, releaseRoot, candidateRoot } = await makeDirs('supervisor-a')
  const repo = await makeRepo()
  const worldA = await makeArtifact(releaseRoot, 'world-a', 'ok')
  const worldB = await makeArtifact(releaseRoot, 'world-b', 'ok')
  const releaseA = await describeRelease(worldA)
  const releaseB = await describeRelease(worldB)
  await seedHome(home)
  await bootstrapSupervisor({ home, from: worldA, releaseRoot })
  const { supervisor, controlPort, hostdPort } = await launch({ home, releaseRoot, candidateRoot, repo })
  try {
    const identity = await readHomeIdentity(home)
    const sessionsBefore = await readdir(join(home, 'sessions'))
    const before = await control(controlPort, '/status')
    assert.equal(before.body.state.current.releaseId, releaseA.releaseId)
    assert.equal(before.body.state.current.home, undefined, 'world 指针不再带 home')
    assert.equal(before.body.supervisor.home, home)
    assert.equal(before.body.supervisor.homeId, identity?.homeId)

    const created = await control(controlPort, '/candidate', 'POST', { from: worldB, commit: await stageCommit(repo) })
    assert.equal(created.status, 200, JSON.stringify(created.body))
    const candidate = created.body.candidate as { id: string; kind: string; release: { releaseId: string }; url: string }
    assert.equal(candidate.kind, 'world')
    assert.equal(candidate.release.releaseId, releaseB.releaseId)
    assert.equal('home' in candidate, false, '候选引用不再带 home')
    // 候选 home 是空的 scratch：只有身份文件，没有 live 的 sessions/records。
    const scratchHome = join(candidateRoot, candidate.id, 'home')
    assert.deepEqual(await readdir(scratchHome), ['home.json'])
    await assertGone(join(scratchHome, 'sessions'))
    // 候选 hostd 真的跑在 scratch home 上；live 的会话列表没变。
    assert.equal((await hostdStatus(candidate.url)).home, scratchHome)
    assert.deepEqual(await readdir(join(home, 'sessions')), sessionsBefore)
    const candidateStatus = await control(controlPort, '/candidate')
    assert.equal(candidateStatus.body.hostd.health, 'healthy')

    const kept = await control(controlPort, '/candidate/keep', 'POST', {})
    assert.equal(kept.status, 200, JSON.stringify(kept.body))
    assert.equal(kept.body.current.releaseId, releaseB.releaseId)
    assert.equal(kept.body.previous.releaseId, releaseA.releaseId)
    assert.equal(kept.body.current.home, undefined)
    assert.equal(kept.body.previous.home, undefined)
    const afterKeep = await control(controlPort, '/status')
    assert.equal(afterKeep.body.state.current.releaseId, releaseB.releaseId)
    assert.equal(afterKeep.body.state.previous.releaseId, releaseA.releaseId)
    assert.equal(afterKeep.body.supervisor.home, home)
    assert.equal(afterKeep.body.hostd.health, 'healthy')
    // 新 current 用的是 live home；候选 scratch 被删掉。
    assert.equal((await hostdStatus(`http://127.0.0.1:${hostdPort}`)).home, home)
    await assertGone(join(candidateRoot, candidate.id))
    assert.deepEqual(await readdir(join(home, 'sessions')), sessionsBefore)
    assert.ok((afterKeep.body.state.journal as { action: string; outcome: string }[]).some((entry) => entry.action === 'keep' && entry.outcome === 'switched'))

    const rolled = await control(controlPort, '/rollback', 'POST', {})
    assert.equal(rolled.status, 200, JSON.stringify(rolled.body))
    assert.equal(rolled.body.current.releaseId, releaseA.releaseId)
    assert.equal(rolled.body.previous.releaseId, releaseB.releaseId)
    const afterRollback = await control(controlPort, '/status')
    assert.equal(afterRollback.body.state.current.releaseId, releaseA.releaseId)
    assert.equal(afterRollback.body.state.previous.releaseId, releaseB.releaseId)
    assert.equal(afterRollback.body.hostd.health, 'healthy')
    assert.equal((await hostdStatus(`http://127.0.0.1:${hostdPort}`)).home, home)
    // 回滚只切代码：会话文件列表全程不变。
    assert.deepEqual(await readdir(join(home, 'sessions')), sessionsBefore)
  } finally {
    await supervisor.shutdown()
    await rm(home, { recursive: true, force: true })
    await rm(releaseRoot, { recursive: true, force: true })
    await rm(candidateRoot, { recursive: true, force: true })
  }
})

test('cancel stops the candidate and deletes its whole scratch directory; the live home stays untouched', async () => {
  const { home, releaseRoot, candidateRoot } = await makeDirs('supervisor-cancel')
  const repo = await makeRepo()
  const worldA = await makeArtifact(releaseRoot, 'world-a', 'ok')
  const worldB = await makeArtifact(releaseRoot, 'world-b', 'ok')
  const releaseA = await describeRelease(worldA)
  await seedHome(home)
  await bootstrapSupervisor({ home, from: worldA, releaseRoot })
  const { supervisor, controlPort, hostdPort } = await launch({ home, releaseRoot, candidateRoot, repo })
  try {
    const sessionsBefore = await readdir(join(home, 'sessions'))
    const created = await control(controlPort, '/candidate', 'POST', { from: worldB, commit: await stageCommit(repo) })
    assert.equal(created.status, 200)
    const candidateId = created.body.candidate.id as string
    assert.equal(await stat(join(candidateRoot, candidateId, 'home')).then((info) => info.isDirectory()), true)
    const cancelled = await control(controlPort, '/candidate/cancel', 'POST', {})
    assert.equal(cancelled.status, 200)
    await assertGone(join(candidateRoot, candidateId))
    assert.equal((await hostdStatus(`http://127.0.0.1:${hostdPort}`)).home, home)
    const status = await control(controlPort, '/status')
    assert.equal(status.body.state.candidate, undefined)
    assert.equal(status.body.state.current.releaseId, releaseA.releaseId)
    assert.equal(status.body.hostd.health, 'healthy')
    assert.deepEqual(await readdir(join(home, 'sessions')), sessionsBefore)
    assert.ok((status.body.state.journal as { action: string; outcome: string }[]).some((entry) => entry.action === 'cancel' && entry.outcome === 'switched'))
  } finally {
    await supervisor.shutdown()
    await rm(home, { recursive: true, force: true })
    await rm(releaseRoot, { recursive: true, force: true })
    await rm(candidateRoot, { recursive: true, force: true })
  }
})

test('candidate failures never switch: schema mismatch, boot failure and scratch-home failure', async () => {
  const { home, releaseRoot, candidateRoot } = await makeDirs('supervisor-a-fail')
  const repo = await makeRepo()
  const worldA = await makeArtifact(releaseRoot, 'world-a', 'ok')
  const schemaB = await makeArtifact(releaseRoot, 'world-schema', 'ok', '{ "schemaVersion": "other" }\n')
  const worldBad = await makeArtifact(releaseRoot, 'world-bad', 'exit')
  const releaseA = await describeRelease(worldA)
  await seedHome(home)
  await bootstrapSupervisor({ home, from: worldA, releaseRoot })
  const { supervisor, controlPort } = await launch({ home, releaseRoot, candidateRoot, repo })
  try {
    const mismatch = await control(controlPort, '/candidate', 'POST', { from: schemaB, commit: await stageCommit(repo) })
    assert.notEqual(mismatch.status, 200)
    assert.equal(mismatch.body.error.code, 'schema-mismatch')
    let status = await control(controlPort, '/status')
    assert.equal(status.body.state.candidate, undefined)
    assert.equal(status.body.state.current.releaseId, releaseA.releaseId)

    const bootFail = await control(controlPort, '/candidate', 'POST', { from: worldBad, commit: await stageCommit(repo) })
    assert.notEqual(bootFail.status, 200)
    assert.equal(bootFail.body.error.code, 'boot-failed')
    status = await control(controlPort, '/status')
    assert.equal(status.body.state.candidate, undefined)
    assert.equal(status.body.state.current.releaseId, releaseA.releaseId)
    assert.deepEqual(await readdir(candidateRoot), [], 'boot 失败的候选 scratch 必须被删掉')
  } finally {
    await supervisor.shutdown()
    await rm(home, { recursive: true, force: true })
    await rm(releaseRoot, { recursive: true, force: true })
    await rm(candidateRoot, { recursive: true, force: true })
  }
})

test('a scratch home that cannot be created fails the candidate explicitly and keeps the current world', async () => {
  const { home, releaseRoot, candidateRoot } = await makeDirs('supervisor-home-fail')
  const repo = await makeRepo()
  const worldA = await makeArtifact(releaseRoot, 'world-a', 'ok')
  const releaseA = await describeRelease(worldA)
  await seedHome(home)
  await bootstrapSupervisor({ home, from: worldA, releaseRoot })
  // 候选根指向一个文件：scratch home 建不出来。
  const fileRoot = join(candidateRoot, 'not-a-dir')
  await writeFile(fileRoot, 'x', 'utf8')
  const second = await launch({ home, releaseRoot, candidateRoot: fileRoot, repo })
  try {
    const failed = await control(second.controlPort, '/candidate', 'POST', { from: worldA, commit: await stageCommit(repo) })
    assert.notEqual(failed.status, 200)
    assert.equal(failed.body.error.code, 'candidate-home-failed')
    const state = await control(second.controlPort, '/status')
    assert.equal(state.body.state.candidate, undefined)
    assert.equal(state.body.state.current.releaseId, releaseA.releaseId)
    assert.equal(state.body.hostd.health, 'healthy')
  } finally {
    await second.supervisor.shutdown()
    await rm(home, { recursive: true, force: true })
    await rm(releaseRoot, { recursive: true, force: true })
    await rm(candidateRoot, { recursive: true, force: true })
  }
})

test('a failed keep restores the pointer and restarts the old release on the live home', async () => {
  const { home, releaseRoot, candidateRoot } = await makeDirs('supervisor-a-keepfail')
  const repo = await makeRepo()
  const worldA = await makeArtifact(releaseRoot, 'world-a', 'ok')
  const worldB = await makeArtifact(releaseRoot, 'world-b', 'ok')
  const releaseA = await describeRelease(worldA)
  await seedHome(home)
  await bootstrapSupervisor({ home, from: worldA, releaseRoot })
  const { supervisor, controlPort, hostdPort } = await launch({ home, releaseRoot, candidateRoot, repo })
  try {
    const sessionsBefore = await readdir(join(home, 'sessions'))
    const created = await control(controlPort, '/candidate', 'POST', { from: worldB, commit: await stageCommit(repo) })
    assert.equal(created.status, 200, JSON.stringify(created.body))
    const candidateId = created.body.candidate.id as string
    // 候选已经起来了；现在让它的 artifact 拒绝 boot，keep 必须回退指针。
    await writeFile(join(worldB, '.fail-on-keep'), 'x', 'utf8')
    const keepFailed = await control(controlPort, '/candidate/keep', 'POST', {})
    assert.notEqual(keepFailed.status, 200)
    assert.equal(keepFailed.body.error.code, 'boot-failed')
    const status = await control(controlPort, '/status')
    assert.equal(status.body.state.current.releaseId, releaseA.releaseId)
    assert.equal(status.body.state.previous, null)
    assert.equal(status.body.state.candidate?.id, candidateId, 'keep 失败时候选指针要还原')
    assert.equal(status.body.hostd.health, 'healthy')
    assert.equal((await hostdStatus(`http://127.0.0.1:${hostdPort}`)).home, home)
    assert.deepEqual(await readdir(join(home, 'sessions')), sessionsBefore)
    assert.ok((status.body.state.journal as { action: string; outcome: string }[]).some((entry) => entry.action === 'keep' && entry.outcome === 'failed'))
    await control(controlPort, '/candidate/cancel', 'POST', {})
    assertGone(join(candidateRoot, candidateId))
  } finally {
    await supervisor.shutdown()
    await rm(home, { recursive: true, force: true })
    await rm(releaseRoot, { recursive: true, force: true })
    await rm(candidateRoot, { recursive: true, force: true })
  }
})

test('a keep refused by the gate lands nothing: HEAD, pointer and candidate stay', async () => {
  const { home, releaseRoot, candidateRoot } = await makeDirs('supervisor-a-gatefail')
  const repo = await makeRepo()
  const worldA = await makeArtifact(releaseRoot, 'world-a', 'ok')
  const worldB = await makeArtifact(releaseRoot, 'world-b', 'ok')
  const releaseA = await describeRelease(worldA)
  await seedHome(home)
  await bootstrapSupervisor({ home, from: worldA, releaseRoot })
  const { supervisor, controlPort } = await launch({
    home,
    releaseRoot,
    candidateRoot,
    repo,
    keepGate: async () => {
      throw new KeepGateError('types', [{ name: 'types', ok: false, detail: 'tsc --noEmit failed on the artifact source' }])
    },
  })
  try {
    const created = await control(controlPort, '/candidate', 'POST', { from: worldB, commit: await stageCommit(repo) })
    assert.equal(created.status, 200, JSON.stringify(created.body))
    const candidateId = created.body.candidate.id as string
    const headBefore = (await git(['rev-parse', 'HEAD'], repo)).trim()

    const refused = await control(controlPort, '/candidate/keep', 'POST', {})
    assert.notEqual(refused.status, 200)
    assert.equal(refused.body.error.code, 'gate-failed')
    // 门槛挡住的 keep 既不落回源码也不动指针：宁可候选留着，也不让源码与运行版本分叉。
    assert.equal((await git(['rev-parse', 'HEAD'], repo)).trim(), headBefore)
    assert.equal((await git(['status', '--porcelain'], repo)).trim(), '')
    const status = await control(controlPort, '/status')
    assert.equal(status.body.state.current.releaseId, releaseA.releaseId)
    assert.equal(status.body.state.candidate?.id, candidateId, 'gate 拒绝时候选要留着，可以 cancel 或重试')
    assert.equal(status.body.hostd.health, 'healthy')
  } finally {
    await supervisor.shutdown()
    await rm(home, { recursive: true, force: true })
    await rm(releaseRoot, { recursive: true, force: true })
    await rm(candidateRoot, { recursive: true, force: true })
  }
})

test('boot, fallback, single instance, v2 rejection and bad state still behave', async () => {
  const { home, releaseRoot, candidateRoot } = await makeDirs('supervisor-base')
  const repo = await makeRepo()
  const worldA = await makeArtifact(releaseRoot, 'world-a', 'ok')
  const worldBad = await makeArtifact(releaseRoot, 'world-bad', 'exit')
  const releaseA = await describeRelease(worldA)
  const releaseBad = await describeRelease(worldBad)
  await seedHome(home)
  await bootstrapSupervisor({ home, from: worldA, releaseRoot })
  const { supervisor, controlPort, hostdPort } = await launch({ home, releaseRoot, candidateRoot, repo })
  try {
    const identity = await readHomeIdentity(home)
    const status = await control(controlPort, '/status')
    assert.equal(status.body.state.current.releaseId, releaseA.releaseId)
    assert.equal(status.body.supervisor.home, home)
    assert.equal(status.body.supervisor.homeId, identity?.homeId)
    assert.equal(status.body.hostd.health, 'healthy')
    assert.equal((await hostdStatus(`http://127.0.0.1:${hostdPort}`)).sessionId, 'fixture')
    // hostd 不写指针：state.json 在 hostd 运行期间不变。
    const before = await readFile(join(home, 'supervisor', 'state.json'), 'utf8')
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 200))
    assert.equal(await readFile(join(home, 'supervisor', 'state.json'), 'utf8'), before)
    // 同 home 第二个 supervisor 被拒。
    const secondPorts = { controlPort: await freePort(), hostdPort: await freePort(), candidatePort: await freePort() }
    await assert.rejects(
      () => startSupervisor({ home, releaseRoot, candidateRoot, ...secondPorts, bootTimeoutMs: 1_000 }),
      (error: unknown) => {
        assert.ok(error instanceof SupervisorError)
        assert.equal(error.code, 'supervisor-locked')
        return true
      },
    )
  } finally {
    await supervisor.shutdown()
  }

  // fallback：current 是坏 artifact，previous 是好的；两个 world 共用 live home。
  const state = await readSupervisorState(home)
  await writeSupervisorState(home, { ...state!, current: releaseBad, previous: releaseA })
  const fallback = await launch({ home, releaseRoot, candidateRoot, repo, bootTimeoutMs: 2_000 })
  try {
    const status = await control(fallback.controlPort, '/status')
    assert.equal(status.body.state.current.releaseId, releaseA.releaseId)
    assert.equal(status.body.hostd.health, 'healthy')
    assert.ok((status.body.state.journal as { action: string; outcome: string }[]).some((entry) => entry.action === 'fallback' && entry.outcome === 'switched'))
  } finally {
    await fallback.supervisor.shutdown()
  }

  // v2 state 明确拒绝：旧格式每个 world 带 home 副本，已不可读。
  await writeFile(join(home, 'supervisor', 'state.json'), JSON.stringify({
    format: 'harness.supervisor/2',
    homeId: 'legacy-home-id',
    current: { ...releaseA },
    previous: null,
    journal: [],
  }, null, 2), 'utf8')
  const v2Ports = { controlPort: await freePort(), hostdPort: await freePort(), candidatePort: await freePort() }
  await assert.rejects(
    () => startSupervisor({ home, releaseRoot, candidateRoot, ...v2Ports, bootTimeoutMs: 1_000 }),
    (error: unknown) => {
      assert.ok(error instanceof SupervisorError)
      assert.equal(error.code, 'state-invalid')
      assert.match(error.message, /harness\.supervisor\/2/)
      assert.match(error.message, /home copy/)
      return true
    },
  )

  // 坏 state.json 同样明确失败。
  await writeFile(join(home, 'supervisor', 'state.json'), '{not json', 'utf8')
  const badPorts = { controlPort: await freePort(), hostdPort: await freePort(), candidatePort: await freePort() }
  await assert.rejects(
    () => startSupervisor({ home, releaseRoot, candidateRoot, ...badPorts, bootTimeoutMs: 1_000 }),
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
