import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createServer } from 'node:net'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { ensureHomeIdentity } from '@new-harness/home-paths'
import {
  bootstrapSupervisor,
  describeRelease,
  startSupervisor,
} from '../src/supervisor.ts'
import type { Supervisor } from '../src/supervisor.ts'
import { startWebHost } from '../../web/src/server.ts'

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
 * 造一个临时 git 仓库，带一条初始提交。
 * @returns 仓库目录。
 */
async function makeRepo(): Promise<string> {
  const repo = await mkdtemp(join(tmpdir(), 'studio-shell-repo-'))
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

/**
 * 造一个带 Studio dist 的 release artifact。
 * @param releaseRoot - release 根。
 * @param name - 目录名。
 * @param shellMarker - 壳页里的标记文本。
 * @param hostdMarker - hostd 脚本里的注释（改变 hostd 内容用）。
 * @param dropEntry - 是否删掉壳入口文件。
 * @returns artifact 目录。
 */
async function makeShellArtifact(
  releaseRoot: string,
  name: string,
  shellMarker: string,
  hostdMarker = 'stable-hostd',
  dropEntry = false,
): Promise<string> {
  const directory = join(releaseRoot, name)
  await mkdir(join(directory, 'hostd'), { recursive: true })
  await mkdir(join(directory, 'shell', 'assets'), { recursive: true })
  await mkdir(join(directory, 'schema'), { recursive: true })
  await writeFile(join(directory, 'schema', 'schema.json'), '{ "schemaVersion": "fixture" }\n', 'utf8')
  if (!dropEntry) {
    await writeFile(
      join(directory, 'shell', 'index.html'),
      `<!doctype html><html><body><div id="shell-marker">${shellMarker}</div><script src="/assets/app.js"></script></body></html>\n`,
      'utf8',
    )
    await writeFile(join(directory, 'shell', 'assets', 'app.js'), `console.log(${JSON.stringify(shellMarker)})\n`, 'utf8')
  }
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
  await writeFile(join(directory, 'hostd', 'server.mjs'), `// ${hostdMarker}
import { createServer } from 'node:http'
const args = process.argv.slice(2)
const port = Number(args[args.indexOf('--port') + 1])
const home = args[args.indexOf('--home') + 1]
const server = createServer((request, response) => {
  if (request.method === 'GET' && request.url === '/api/status') {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ sessionId: 'fixture', home, accepting: true }))
    return
  }
  if (request.method === 'POST' && request.url === '/api/capability/attach') {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ attached: [] }))
    return
  }
  if (request.method === 'GET' && request.url === '/api/sessions') {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ sessions: [] }))
    return
  }
  response.writeHead(404)
  response.end()
})
server.listen(port, '127.0.0.1', () => process.stdout.write('fixture hostd listening on ' + port + '\\n'))
`, 'utf8')
  return directory
}

/**
 * 造临时 home、release 根、候选根；home 带身份文件。
 * @param prefix - 前缀。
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
 * 起一个 supervisor。
 * @param dirs - home/releaseRoot/candidateRoot。
 * @returns supervisor 与端口。
 */
async function launch(dirs: { home: string; releaseRoot: string; candidateRoot: string; repo: string }): Promise<{
  supervisor: Supervisor
  controlPort: number
  hostdPort: number
}> {
  const controlPort = await freePort()
  const hostdPort = await freePort()
  const candidatePort = await freePort()
  const previewPort = await freePort()
  const supervisor = await startSupervisor({
    home: dirs.home,
    releaseRoot: dirs.releaseRoot,
    candidateRoot: dirs.candidateRoot,
    repo: dirs.repo,
    controlPort,
    hostdPort,
    candidatePort,
    previewPort,
    bootTimeoutMs: 8_000,
  })
  return { supervisor, controlPort, hostdPort }
}

test('preview-shell serves the candidate dist, proxies reads and refuses every write', async () => {
  const repo = await makeRepo()
  const { home, releaseRoot, candidateRoot } = await makeDirs('studio-b')
  const worldA = await makeShellArtifact(releaseRoot, 'world-a', 'shell-a')
  const worldB = await makeShellArtifact(releaseRoot, 'world-b', 'shell-b')
  await mkdir(home, { recursive: true })
  await bootstrapSupervisor({ home, from: worldA, releaseRoot })
  const { supervisor, controlPort } = await launch({ home, releaseRoot, candidateRoot, repo })
  try {
    const created = await control(controlPort, '/candidate-shell', 'POST', { from: worldB, commit: await stageCommit(repo) })
    assert.equal(created.status, 200)
    const candidate = created.body.candidate as { kind: string; previewUrl: string; release: { releaseId: string } }
    assert.equal(candidate.kind, 'shell')
    assert.equal(candidate.release.releaseId, (await describeRelease(worldB)).releaseId)

    // 候选页：根与 /shell/studio/ 都能打开，带的是候选壳的标记。
    for (const path of ['/', '/shell/studio/']) {
      const page = await fetch(`${candidate.previewUrl}${path}`)
      assert.equal(page.status, 200)
      const html = await page.text()
      assert.match(html, /shell-b/)
      assert.doesNotMatch(html, /Bearer /)
    }
    // 静态资源从候选 dist 伺服。
    const asset = await fetch(`${candidate.previewUrl}/assets/app.js`)
    assert.equal(asset.status, 200)
    assert.match(await asset.text(), /shell-b/)

    // 只读代理：GET 状态 200；写与白名单外路径一律 403 preview-read-only。
    const status = await fetch(`${candidate.previewUrl}/api/status`)
    assert.equal(status.status, 200)
    assert.equal((await status.json() as { sessionId: string }).sessionId, 'fixture')
    const write = await fetch(`${candidate.previewUrl}/api/capability/attach`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    assert.equal(write.status, 403)
    assert.equal((await write.json() as { error: { code: string } }).error.code, 'preview-read-only')
    const outside = await fetch(`${candidate.previewUrl}/api/session/mode`)
    assert.equal(outside.status, 403)
  } finally {
    await supervisor.shutdown()
    await rm(home, { recursive: true, force: true })
    await rm(releaseRoot, { recursive: true, force: true })
    await rm(candidateRoot, { recursive: true, force: true })
    await rm(repo, { recursive: true, force: true })
  }
})

test('a shell candidate may only change the shell; keep swaps the shell only and rollback returns it', async () => {
  const repo = await makeRepo()
  const { home, releaseRoot, candidateRoot } = await makeDirs('studio-b-keep')
  const worldA = await makeShellArtifact(releaseRoot, 'world-a', 'shell-a')
  const worldB = await makeShellArtifact(releaseRoot, 'world-b', 'shell-b')
  // hostd 内容不同：不是合法 shell 候选。
  const outside = await makeShellArtifact(releaseRoot, 'world-outside', 'shell-x', 'different-hostd')
  // 壳入口缺失：preview-shell 起不来，候选不能留下。
  const brokenShell = await makeShellArtifact(releaseRoot, 'world-broken-shell', 'shell-broken', 'stable-hostd', true)
  await mkdir(home, { recursive: true })
  await mkdir(join(home, 'sessions'), { recursive: true })
  await writeFile(join(home, 'sessions', 's1.jsonl'), '{"session":"s1"}\n', 'utf8')
  await bootstrapSupervisor({ home, from: worldA, releaseRoot })
  const { supervisor, controlPort } = await launch({ home, releaseRoot, candidateRoot, repo })
  try {
    const before = await control(controlPort, '/status')
    const hostdPid = before.body.hostd.pid as number
    const currentReleaseId = before.body.state.current.releaseId as string
    const releaseA = (await describeRelease(worldA)).releaseId
    const releaseB = (await describeRelease(worldB)).releaseId

    const refusedHostd = await control(controlPort, '/candidate-shell', 'POST', { from: outside, commit: await stageCommit(repo) })
    assert.notEqual(refusedHostd.status, 200)
    assert.equal(refusedHostd.body.error.code, 'shell-candidate-invalid')

    const refusedBroken = await control(controlPort, '/candidate-shell', 'POST', { from: brokenShell, commit: await stageCommit(repo) })
    assert.notEqual(refusedBroken.status, 200)
    assert.equal(refusedBroken.body.error.code, 'shell-candidate-invalid')

    const created = await control(controlPort, '/candidate-shell', 'POST', { from: worldB, commit: await stageCommit(repo) })
    assert.equal(created.status, 200)
    const previewUrl = created.body.candidate.previewUrl as string
    const previewPidBeforeKeep = supervisor.hostd()?.pid

    const kept = await control(controlPort, '/candidate/keep', 'POST', {})
    assert.equal(kept.status, 200)
    assert.equal(kept.body.current.releaseId, releaseB)
    assert.equal(kept.body.previous.releaseId, currentReleaseId)
    assert.equal(kept.body.current.home, undefined)
    const afterKeep = await control(controlPort, '/status')
    assert.equal(afterKeep.body.state.current.releaseId, releaseB)
    // B 不重启 hostd：对话/数据不动。
    assert.equal(afterKeep.body.hostd.pid, hostdPid)
    assert.equal(previewPidBeforeKeep, hostdPid)
    // 预览页已经关闭，数据文件还在。
    assert.equal(await fetch(`${previewUrl}/shell-health`).then((response) => response.status).catch(() => 0), 0)
    assert.equal(await readFile(join(home, 'sessions', 's1.jsonl'), 'utf8'), '{"session":"s1"}\n')

    // rollback 只切 artifact 指针，用 live home 重启 hostd；数据不回滚。
    const rolled = await control(controlPort, '/rollback', 'POST', {})
    assert.equal(rolled.status, 200)
    assert.equal(rolled.body.current.releaseId, releaseA)
    const afterRollback = await control(controlPort, '/status')
    assert.equal(afterRollback.body.state.current.releaseId, releaseA)
    assert.equal(afterRollback.body.hostd.health, 'healthy')
    assert.equal(await readFile(join(home, 'sessions', 's1.jsonl'), 'utf8'), '{"session":"s1"}\n')
    assert.ok((afterRollback.body.state.journal as { action: string; outcome: string }[]).some((entry) => entry.action === 'rollback' && entry.outcome === 'switched'))
  } finally {
    await supervisor.shutdown()
    await rm(home, { recursive: true, force: true })
    await rm(releaseRoot, { recursive: true, force: true })
    await rm(candidateRoot, { recursive: true, force: true })
    await rm(repo, { recursive: true, force: true })
  }
})

test('apps/web serves the supervisor current shell and follows shell keep without restarting', async () => {
  const repo = await makeRepo()
  const { home, releaseRoot, candidateRoot } = await makeDirs('studio-web')
  const worldA = await makeShellArtifact(releaseRoot, 'world-a', 'shell-a')
  const worldB = await makeShellArtifact(releaseRoot, 'world-b', 'shell-b')
  await mkdir(home, { recursive: true })
  await bootstrapSupervisor({ home, from: worldA, releaseRoot })
  const { supervisor, controlPort } = await launch({ home, releaseRoot, candidateRoot, repo })
  const previousDist = process.env.HARNESS_DIST
  delete process.env.HARNESS_DIST
  let web: Awaited<ReturnType<typeof startWebHost>> | undefined
  try {
    web = await startWebHost({ port: 0, home, cwd: home, hostdUrl: supervisor.hostdUrl })
    const pageA = await (await fetch(web.url + '/')).text()
    assert.match(pageA, /shell-a/)
    // 静态资源也从 current artifact 的壳目录伺服。
    const assetA = await fetch(`${web.url}/assets/app.js`)
    assert.equal(assetA.status, 200)
    assert.match(await assetA.text(), /shell-a/)

    // B：候选壳 keep 后，同一个 web 刷新就是新 Studio；home 不变。
    const created = await control(controlPort, '/candidate-shell', 'POST', { from: worldB, commit: await stageCommit(repo) })
    assert.equal(created.status, 200)
    const kept = await control(controlPort, '/candidate/keep', 'POST', {})
    assert.equal(kept.status, 200)
    assert.equal(kept.body.current.releaseId, (await describeRelease(worldB)).releaseId)
    const pageB = await (await fetch(web.url + '/')).text()
    assert.match(pageB, /shell-b/)
    assert.match(await (await fetch(`${web.url}/assets/app.js`)).text(), /shell-b/)
    assert.equal((await control(controlPort, '/status')).body.supervisor.home, home)

    // rollback 后页面回到旧 Studio。
    await control(controlPort, '/rollback', 'POST', {})
    const pageBack = await (await fetch(web.url + '/')).text()
    assert.match(pageBack, /shell-a/)

    // 坏 state：明确 500，不回落到源 dist。
    const statePath = join(home, 'supervisor', 'state.json')
    const goodState = await readFile(statePath, 'utf8')
    await writeFile(statePath, '{not json', 'utf8')
    const broken = await fetch(web.url + '/')
    assert.equal(broken.status, 500)
    assert.match(await broken.text(), /supervisor state/)
    await writeFile(statePath, goodState, 'utf8')
    assert.equal((await fetch(web.url + '/')).status, 200)

  } finally {
    await web?.close()
    await supervisor.shutdown()
    if (previousDist === undefined) delete process.env.HARNESS_DIST
    else process.env.HARNESS_DIST = previousDist
    await rm(home, { recursive: true, force: true })
    await rm(releaseRoot, { recursive: true, force: true })
    await rm(candidateRoot, { recursive: true, force: true })
    await rm(repo, { recursive: true, force: true })
  }
})

test('web without HARNESS_DIST and without supervisor state fails explicitly', async () => {
  const home = await mkdtemp(join(tmpdir(), 'studio-web-offline-'))
  const previousDist = process.env.HARNESS_DIST
  delete process.env.HARNESS_DIST
  try {
    await assert.rejects(
      () => startWebHost({ port: 0, home, cwd: home }),
      (error: unknown) => {
        assert.ok(error instanceof Error)
        assert.match(error.message, /no supervisor world/)
        return true
      },
    )
  } finally {
    if (previousDist === undefined) delete process.env.HARNESS_DIST
    else process.env.HARNESS_DIST = previousDist
    await rm(home, { recursive: true, force: true })
  }
})
