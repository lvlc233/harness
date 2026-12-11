import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import test from 'node:test'
import { ensureHomeIdentity } from '@new-harness/home-paths'
import { buildWorldArtifact, BuildError } from '../src/build.ts'
import { createWorktree } from '../src/worktree.ts'
import { bootstrapSupervisor, startSupervisor } from '../src/supervisor.ts'
import type { Supervisor } from '../src/supervisor.ts'
import { readReleaseIdentity } from '../../../packages/release/src/index.ts'

const run = promisify(execFile)

/**
 * 跑 git。
 * @param args - 参数。
 * @param cwd - 目录。
 * @returns stdout。
 */
async function git(args: readonly string[], cwd?: string): Promise<string> {
  return (await run('git', [...(cwd === undefined ? [] : ['-C', cwd]), ...args])).stdout
}

/**
 * fixture hostd 源码：导入候选包里的标记。
 * @param marker - hostd 自身标记。
 * @returns TypeScript 源码。
 */
function hostdSource(marker: string): string {
  return `import { createServer } from 'node:http'
import { exampleMarker } from '@new-harness/example-lib'
if (process.argv.includes('--help')) { process.stdout.write('fixture hostd\\n'); process.exit(0) }
const args = process.argv.slice(2)
const port = Number(args[args.indexOf('--port') + 1])
const home = args[args.indexOf('--home') + 1]
const marker = '${marker}'
const server = createServer((request, response) => {
  const send = (status: number, body: unknown) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(body)) }
  if (request.method === 'GET' && request.url === '/api/status') { send(200, { sessionId: 'candidate-hostd', home, marker, pkg: exampleMarker, accepting: true }); return }
  if (request.method === 'GET' && request.url === '/api/sessions') { send(200, { sessions: [] }); return }
  send(404, { error: 'not found' })
})
server.listen(port, '127.0.0.1', () => process.stdout.write('fixture candidate hostd listening\\n'))
`
}

/**
 * fixture 候选包源码。
 * @param marker - 可观察标记。
 * @returns TypeScript 源码。
 */
function packageSource(marker: string): string {
  return `export const exampleMarker = '${marker}'\n`
}

/**
 * 造一个带 hostd 源码与候选包的 git 仓库。
 * @param marker - 初始 hostd 标记。
 * @param pkgMarker - 初始包标记。
 * @returns 仓库目录。
 */
async function makeHostdRepo(marker = 'hostd-v1', pkgMarker = 'pkg-v1'): Promise<string> {
  const repo = await mkdtemp(join(tmpdir(), 'pkg-repo-'))
  await git(['init', '-q'], repo)
  await writeFile(join(repo, '.gitignore'), 'node_modules/\ndist/\n', 'utf8')
  await git(['config', 'user.email', 'worker@example.com'], repo)
  await git(['config', 'user.name', 'worker'], repo)
  await git(['config', 'core.autocrlf', 'false'], repo)
  await mkdir(join(repo, 'apps', 'hostd', 'src'), { recursive: true })
  await writeFile(join(repo, 'apps', 'hostd', 'src', 'bin.ts'), hostdSource(marker), 'utf8')
  await mkdir(join(repo, 'packages', 'example', 'example-lib', 'src'), { recursive: true })
  await writeFile(join(repo, 'packages', 'example', 'example-lib', 'package.json'), JSON.stringify({
    name: '@new-harness/example-lib',
    version: '0.0.0',
    private: true,
    type: 'module',
    exports: { '.': './src/index.ts' },
  }, null, 2), 'utf8')
  await writeFile(join(repo, 'packages', 'example', 'example-lib', 'src', 'index.ts'), packageSource(pkgMarker), 'utf8')
  await git(['add', '.'], repo)
  await git(['commit', '-q', '-m', 'hostd + package fixture'], repo)
  return repo
}

/**
 * 造 current artifact（hostd fixture + schema/shell）。
 * @param root - 根。
 * @param hostdMarker - current hostd 的标记。
 * @returns 目录。
 */
async function makeCurrent(root: string, hostdMarker = 'current-hostd'): Promise<string> {
  const directory = join(root, 'current')
  await mkdir(join(directory, 'hostd'), { recursive: true })
  await mkdir(join(directory, 'schema'), { recursive: true })
  await mkdir(join(directory, 'shell'), { recursive: true })
  await writeFile(join(directory, 'hostd', 'server.mjs'), `import { createServer } from 'node:http'
const args = process.argv.slice(2)
const port = Number(args[args.indexOf('--port') + 1])
const home = args[args.indexOf('--home') + 1]
const server = createServer((request, response) => {
  const send = (status, body) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(body)) }
  if (request.method === 'GET' && request.url === '/api/status') { send(200, { sessionId: 'current-hostd', home, marker: '${hostdMarker}', accepting: true }); return }
  if (request.method === 'GET' && request.url === '/api/sessions') { send(200, { sessions: [] }); return }
  send(404, { error: 'not found' })
})
server.listen(port, '127.0.0.1', () => process.stdout.write('current fixture hostd listening\\n'))
`, 'utf8')
  await writeFile(join(directory, 'schema', 'schema.json'), '{ "schemaVersion": "pkg-fixture" }\n', 'utf8')
  await writeFile(join(directory, 'shell', 'index.html'), '<div id="shell">current-shell</div>\n', 'utf8')
  await writeFile(join(directory, 'release.json'), JSON.stringify({
    name: 'current-world',
    hostd: 'hostd',
    hostdEntry: 'server.mjs',
    shell: 'shell',
    schema: 'schema',
    bundle: [],
    entry: 'index.html',
    buildRuntime: { node: 'fixture-node', tsx: 'fixture-tsx', hash: 'pkg-runtime' },
  }), 'utf8')
  return directory
}

/**
 * 取空闲端口。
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

test('world build carries candidate packages and resolves @new-harness to them', async () => {
  const repo = await makeHostdRepo('hostd-v1', 'pkg-v1')
  const home = await mkdtemp(join(tmpdir(), 'pkg-home-'))
  const artifactRoot = await mkdtemp(join(tmpdir(), 'pkg-current-'))
  const current = await makeCurrent(artifactRoot)
  const nodeModules = resolve('node_modules')
  try {
    const entry = await createWorktree({ home, repo, id: 'pkg-cand' })
    const built = await buildWorldArtifact({
      home,
      artifactRoot: artifactRoot,
      worktree: entry.path,
      currentArtifact: current,
      nodeModulesSource: nodeModules,
      timeoutMs: 30_000,
    })
    const currentIdentity = await readReleaseIdentity(current)
    const identity = await readReleaseIdentity(built.artifactDir)
    assert.notEqual(identity.releaseId, currentIdentity.releaseId)
    assert.equal(identity.content.schema, currentIdentity.content.schema)
    assert.equal(built.manifest.hostdEntry, 'server.mjs')
    // artifact 里就是候选包；解析层把 @new-harness/example-lib 指过去。
    assert.equal(await stat(join(built.artifactDir, 'hostd', 'packages', 'example', 'example-lib', 'src', 'index.ts')).then((value) => value.isFile()), true)
    assert.equal(await stat(join(built.artifactDir, 'node_modules', '@new-harness', 'example-lib', 'src', 'index.ts')).then((value) => value.isFile()), true)

    // 候选包语法错误：装载检查失败，不留下 artifact。
    await writeFile(join(entry.path, 'packages', 'example', 'example-lib', 'src', 'index.ts'), 'export const broken = {\n', 'utf8')
    await assert.rejects(
      () => buildWorldArtifact({
        home,
        artifactRoot: artifactRoot,
        worktree: entry.path,
        currentArtifact: current,
        nodeModulesSource: nodeModules,
        timeoutMs: 30_000,
      }),
      (error: unknown) => error instanceof BuildError && error.code === 'build-failed',
    )
    // 候选包入口缺失：明确失败，也不回落到 live 包。
    await rm(join(entry.path, 'packages', 'example', 'example-lib', 'src', 'index.ts'), { force: true })
    await assert.rejects(
      () => buildWorldArtifact({
        home,
        artifactRoot: artifactRoot,
        worktree: entry.path,
        currentArtifact: current,
        nodeModulesSource: nodeModules,
        timeoutMs: 30_000,
      }),
      (error: unknown) => error instanceof BuildError && error.code === 'build-failed',
    )
  } finally {
    await rm(home, { recursive: true, force: true })
    await rm(repo, { recursive: true, force: true })
    await rm(artifactRoot, { recursive: true, force: true })
  }
})

test('worktree package → candidate → keep the artifact → rollback; live home never changes and broken package never switches', async () => {
  const repo = await makeHostdRepo('hostd-v1', 'pkg-v1')
  const home = await mkdtemp(join(tmpdir(), 'pkg-e2e-home-'))
  const artifactRoot = await mkdtemp(join(tmpdir(), 'pkg-e2e-current-'))
  const candidateRoot = await mkdtemp(join(tmpdir(), 'pkg-e2e-candidates-'))
  const current = await makeCurrent(artifactRoot)
  await mkdir(join(home, 'sessions'), { recursive: true })
  await writeFile(join(home, 'sessions', 's1.jsonl'), '{"session":"s1"}\n', 'utf8')
  await ensureHomeIdentity(home)
  await symlink(resolve('node_modules'), join(repo, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir').catch(() => undefined)
  await bootstrapSupervisor({ home, from: current, releaseRoot: artifactRoot })
  const controlPort = await freePort()
  const hostdPort = await freePort()
  const supervisor: Supervisor = await startSupervisor({
    home,
    releaseRoot: artifactRoot,
    candidateRoot,
    repo,
    // 这些用例验证候选与源码落回；夹具仓库没有 tsconfig，类型检查由门槛自己的用例覆盖。
    keepGate: async () => [],
    controlPort,
    hostdPort,
    candidatePort: await freePort(),
    previewPort: await freePort(),
    bootTimeoutMs: 30_000,
    buildTimeoutMs: 90_000,
  })
  try {
    const sessionsBefore = await readdir(join(home, 'sessions'))
    const worktree = await control(controlPort, '/worktree', 'POST', { id: 'pkg-e2e' })
    assert.equal(worktree.status, 200)
    const worktreePath = worktree.body.worktree.path as string
    const packageFile = join(worktreePath, 'packages', 'example', 'example-lib', 'src', 'index.ts')

    // 候选包 v1 → candidate → 候选 hostd 显示候选包行为；候选 scratch home 是空的。
    const candidateV1 = await control(controlPort, '/candidate', 'POST', { fromWorktree: 'pkg-e2e' })
    assert.equal(candidateV1.status, 200, JSON.stringify(candidateV1.body))
    const candidateUrl = createdUrl(candidateV1)
    const candidateId = candidateV1.body.candidate.id as string
    const candidateStatus = await (await fetch(`${candidateUrl}/api/status`)).json() as { pkg: string; home: string }
    assert.equal(candidateStatus.pkg, 'pkg-v1')
    assert.equal(candidateStatus.home, join(candidateRoot, candidateId, 'home'))
    assert.equal(await stat(join(candidateRoot, candidateId, 'home', 'sessions')).then(() => 'exists').catch(() => 'gone'), 'gone')
    // live home 的会话列表在候选期间没变。
    assert.deepEqual(await readdir(join(home, 'sessions')), sessionsBefore)
    const keptV1 = await control(controlPort, '/candidate/keep', 'POST', {})
    assert.equal(keptV1.status, 200)
    assert.equal((await (await fetch(`http://127.0.0.1:${hostdPort}/api/status`)).json() as { pkg: string }).pkg, 'pkg-v1')
    assert.deepEqual(await readdir(join(home, 'sessions')), sessionsBefore)

    // 改候选包 → 第二个 candidate → keep → rollback 回 v1；全程 live home 不变。
    await writeFile(packageFile, packageSource('pkg-v2'), 'utf8')
    const candidateV2 = await control(controlPort, '/candidate', 'POST', { fromWorktree: 'pkg-e2e' })
    assert.equal(candidateV2.status, 200, JSON.stringify(candidateV2.body))
    const statusV2 = await (await fetch(`${createdUrl(candidateV2)}/api/status`)).json() as { pkg: string }
    assert.equal(statusV2.pkg, 'pkg-v2')
    const keptV2 = await control(controlPort, '/candidate/keep', 'POST', {})
    assert.equal(keptV2.status, 200)
    assert.equal((await (await fetch(`http://127.0.0.1:${hostdPort}/api/status`)).json() as { pkg: string }).pkg, 'pkg-v2')
    assert.deepEqual(await readdir(join(home, 'sessions')), sessionsBefore)
    const rolled = await control(controlPort, '/rollback', 'POST', {})
    assert.equal(rolled.status, 200)
    assert.equal((await (await fetch(`http://127.0.0.1:${hostdPort}/api/status`)).json() as { pkg: string }).pkg, 'pkg-v1')
    assert.deepEqual(await readdir(join(home, 'sessions')), sessionsBefore)

    // 坏包语法：构建失败，不产生候选，current 仍是 v1。
    const currentBeforeBroken = await control(controlPort, '/status')
    await writeFile(packageFile, 'export const broken = {\n', 'utf8')
    const broken = await control(controlPort, '/candidate', 'POST', { fromWorktree: 'pkg-e2e' })
    assert.equal(broken.status, 500, JSON.stringify(broken.body))
    assert.equal(broken.body.error.code, 'build-failed')
    const afterBroken = await control(controlPort, '/status')
    assert.equal(afterBroken.body.state.current.releaseId, currentBeforeBroken.body.state.current.releaseId)
    assert.equal(afterBroken.body.state.candidate, undefined)
    const statusAfterBroken = await (await fetch(`http://127.0.0.1:${hostdPort}/api/status`)).json() as { pkg: string }
    assert.equal(statusAfterBroken.pkg, 'pkg-v1')
    assert.deepEqual(await readdir(join(home, 'sessions')), sessionsBefore)
  } finally {
    await supervisor.shutdown()
    await rm(home, { recursive: true, force: true })
    await rm(repo, { recursive: true, force: true })
    await rm(artifactRoot, { recursive: true, force: true })
    await rm(candidateRoot, { recursive: true, force: true })
  }
})

test('two self-modification rounds stack: the next worktree starts at the kept commit', async () => {
  const repo = await makeHostdRepo('hostd-v1', 'pkg-v1')
  const home = await mkdtemp(join(tmpdir(), 'stack-home-'))
  const artifactRoot = await mkdtemp(join(tmpdir(), 'stack-current-'))
  const candidateRoot = await mkdtemp(join(tmpdir(), 'stack-candidates-'))
  const current = await makeCurrent(artifactRoot)
  await ensureHomeIdentity(home)
  await symlink(resolve('node_modules'), join(repo, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir').catch(() => undefined)
  await bootstrapSupervisor({ home, from: current, releaseRoot: artifactRoot })
  const controlPort = await freePort()
  const hostdPort = await freePort()
  const supervisor: Supervisor = await startSupervisor({
    home,
    releaseRoot: artifactRoot,
    candidateRoot,
    repo,
    // 这里验证连续两轮的基点与叠加；夹具仓库没有 tsconfig，类型检查由门槛自己的用例覆盖。
    keepGate: async () => [],
    controlPort,
    hostdPort,
    candidatePort: await freePort(),
    previewPort: await freePort(),
    bootTimeoutMs: 30_000,
    buildTimeoutMs: 90_000,
  })
  try {
    const pkgRelative = join('packages', 'example', 'example-lib', 'src', 'index.ts')
    const hostdRelative = join('apps', 'hostd', 'src', 'bin.ts')

    // 第一轮：只改候选包，keep 把提交落回 live repo。
    const first = await control(controlPort, '/worktree', 'POST', { id: 'stack-1' })
    assert.equal(first.status, 200, JSON.stringify(first.body))
    await writeFile(join(first.body.worktree.path as string, pkgRelative), packageSource('pkg-a'), 'utf8')
    const candidateOne = await control(controlPort, '/candidate', 'POST', { fromWorktree: 'stack-1' })
    assert.equal(candidateOne.status, 200, JSON.stringify(candidateOne.body))
    const keptOne = await control(controlPort, '/candidate/keep', 'POST', {})
    assert.equal(keptOne.status, 200, JSON.stringify(keptOne.body))
    const headOne = (await git(['rev-parse', 'HEAD'], repo)).trim()
    assert.equal(keptOne.body.current.sourceCommit, headOne)
    assert.equal(await git(['status', '--porcelain'], repo), '')

    // 第二轮：新 worktree 的基点就是第一轮 keep 的提交，第一轮改动已在里面。
    const second = await control(controlPort, '/worktree', 'POST', { id: 'stack-2' })
    assert.equal(second.status, 200, JSON.stringify(second.body))
    assert.equal(second.body.worktree.commit, headOne)
    assert.match(await readFile(join(second.body.worktree.path as string, pkgRelative), 'utf8'), /pkg-a/)
    await writeFile(join(second.body.worktree.path as string, hostdRelative), hostdSource('hostd-b'), 'utf8')
    const candidateTwo = await control(controlPort, '/candidate', 'POST', { fromWorktree: 'stack-2' })
    assert.equal(candidateTwo.status, 200, JSON.stringify(candidateTwo.body))
    const keptTwo = await control(controlPort, '/candidate/keep', 'POST', {})
    assert.equal(keptTwo.status, 200, JSON.stringify(keptTwo.body))
    const headTwo = (await git(['rev-parse', 'HEAD'], repo)).trim()
    assert.equal(keptTwo.body.current.sourceCommit, headTwo)
    assert.equal(await git(['status', '--porcelain'], repo), '')

    // 两轮的改动都在最终源码与最终 artifact 里。
    assert.match(await readFile(join(repo, pkgRelative), 'utf8'), /pkg-a/)
    assert.match(await readFile(join(repo, hostdRelative), 'utf8'), /hostd-b/)
    const live = await (await fetch(`http://127.0.0.1:${hostdPort}/api/status`)).json() as { pkg: string; marker: string }
    assert.equal(live.pkg, 'pkg-a')
    assert.equal(live.marker, 'hostd-b')

    // 退回一轮：只有第二轮那条提交被 revert，第一轮改动仍在本分支上。
    const rolled = await control(controlPort, '/rollback', 'POST', {})
    assert.equal(rolled.status, 200, JSON.stringify(rolled.body))
    assert.match(await git(['log', '--oneline', '-1'], repo), /Revert/)
    assert.match(await readFile(join(repo, pkgRelative), 'utf8'), /pkg-a/)
    assert.match(await readFile(join(repo, hostdRelative), 'utf8'), /hostd-v1/)
    const afterRollback = await (await fetch(`http://127.0.0.1:${hostdPort}/api/status`)).json() as { pkg: string; marker: string }
    assert.equal(afterRollback.pkg, 'pkg-a')
    assert.equal(afterRollback.marker, 'hostd-v1')
  } finally {
    await supervisor.shutdown()
    await rm(home, { recursive: true, force: true })
    await rm(repo, { recursive: true, force: true })
    await rm(artifactRoot, { recursive: true, force: true })
    await rm(candidateRoot, { recursive: true, force: true })
  }
})

/**
 * 从候选创建响应里取候选 hostd 地址。
 * @param response - 控制面响应。
 * @returns hostd 根地址。
 */
function createdUrl(response: { body: any }): string {
  return response.body.candidate.url as string
}
