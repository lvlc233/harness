import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import test from 'node:test'
import { ensureHomeIdentity } from '@new-harness/home-paths'
import { buildFirstWorldArtifact, buildFullArtifact, buildShellArtifact, BuildError, firstWorldSchemaText } from '../src/build.ts'
import { createWorktree } from '../src/worktree.ts'
import { bootstrapSupervisor, describeRelease, startSupervisor } from '../src/supervisor.ts'
import type { Supervisor } from '../src/supervisor.ts'
import { startWebHost } from '../../web/src/server.ts'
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

const BUILD_SCRIPT = `import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const source = await readFile('studio.txt', 'utf8').catch(() => '')
const stable = await readFile('node_modules/stable-marker.txt', 'utf8').catch(() => '')
if (stable.trim() !== 'stable-deps') {
  console.error('dependency identity changed: ' + JSON.stringify(stable))
  process.exit(1)
}
if (source.includes('FAIL')) {
  console.error('build error: unexpected syntax token')
  process.exit(1)
}
if (source.includes('HANG')) {
  await new Promise((resolve) => setTimeout(resolve, 30_000))
}
if (source.includes('NOOUTPUT')) process.exit(0)
const marker = source.trim()
await mkdir(join('apps', 'studio', 'dist', 'assets'), { recursive: true })
await writeFile(join('apps', 'studio', 'dist', 'index.html'), '<!doctype html><html><head><title>' + marker + '</title></head><body>' + marker + '</body></html>\\n', 'utf8')
await writeFile(join('apps', 'studio', 'dist', 'assets', 'app.js'), 'console.log(' + JSON.stringify(marker) + ')\\n', 'utf8')
console.log('built ' + marker)
`

/**
 * 造一个带小构建项目的 git 仓库。
 * @returns 仓库目录。
 */
async function makeBuildRepo(): Promise<string> {
  const repo = await mkdtemp(join(tmpdir(), 'build-repo-'))
  await git(['init', '-q'], repo)
  await writeFile(join(repo, '.gitignore'), 'node_modules/\ndist/\n', 'utf8')
  await git(['config', 'user.email', 'worker@example.com'], repo)
  await git(['config', 'user.name', 'worker'], repo)
  await git(['config', 'core.autocrlf', 'false'], repo)
  await writeFile(join(repo, 'studio.txt'), 'old-shell\n', 'utf8')
  await writeFile(join(repo, 'build.mjs'), BUILD_SCRIPT, 'utf8')
  await mkdir(join(repo, 'apps', 'studio'), { recursive: true })
  await git(['add', '.'], repo)
  await git(['commit', '-q', '-m', 'fixture project'], repo)
  return repo
}

/**
 * 造一个 current release artifact。
 * @param root - 根。
 * @param shellMarker - 旧壳标记。
 * @returns 目录。
 */
async function makeCurrentArtifact(root: string, shellMarker = 'old-shell'): Promise<string> {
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
  if (request.method === 'GET' && request.url === '/api/status') { send(200, { sessionId: 'fixture', home, accepting: true }); return }
  if (request.method === 'GET' && request.url === '/api/sessions') { send(200, { sessions: [] }); return }
  send(404, { error: 'not found' })
})
server.listen(port, '127.0.0.1', () => process.stdout.write('fixture hostd listening on ' + port + '\\n'))
`, 'utf8')
  await writeFile(join(directory, 'schema', 'schema.json'), '{ "schemaVersion": "build-fixture" }\n', 'utf8')
  await writeFile(join(directory, 'shell', 'index.html'), `<div id="shell">${shellMarker}</div>\n`, 'utf8')
  await writeFile(join(directory, 'release.json'), JSON.stringify({
    name: 'current-world',
    hostd: 'hostd',
    hostdEntry: 'server.mjs',
    shell: 'shell',
    schema: 'schema',
    bundle: [],
    entry: 'index.html',
    buildRuntime: { node: 'fixture-node', tsx: 'fixture-tsx', hash: 'fixture-runtime' },
  }), 'utf8')
  return directory
}

/**
 * 造稳定 node_modules 副本。
 * @returns 目录。
 */
async function makeStableModules(): Promise<string> {
  const modules = await mkdtemp(join(tmpdir(), 'build-modules-'))
  await writeFile(join(modules, 'stable-marker.txt'), 'stable-deps\n', 'utf8')
  // hostd launcher 用 <artifact>/node_modules/tsx 装载源码；稳定副本里要有可解析的 tsx。
  await mkdir(join(modules, 'tsx', 'dist'), { recursive: true })
  await writeFile(join(modules, 'tsx', 'dist', 'cli.mjs'), '// fixture tsx launcher\n', 'utf8')
  // 稳定副本可以只带外部依赖；@new-harness 由 artifact 自己的候选包补齐。
  await mkdir(join(modules, '@new-harness'), { recursive: true })
  return modules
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

test('build turns a worktree into a shell-only artifact with stable deps', async () => {
  const repo = await makeBuildRepo()
  const home = await mkdtemp(join(tmpdir(), 'build-home-'))
  const artifactRoot = await mkdtemp(join(tmpdir(), 'build-current-'))
  const modules = await makeStableModules()
  const current = await makeCurrentArtifact(artifactRoot)
  const currentIdentity = await readReleaseIdentity(current)
  try {
    const entry = await createWorktree({ home, repo, id: 'cand-build' })
    // agent 在候选里改依赖目录：构建前必须被稳定链接替换。
    await mkdir(join(entry.path, 'node_modules'), { recursive: true })
    await writeFile(join(entry.path, 'node_modules', 'stable-marker.txt'), 'tampered\n', 'utf8')
    await writeFile(join(entry.path, 'studio.txt'), 'new-title\n', 'utf8')

    const built = await buildShellArtifact({
      home,
      worktree: entry.path,
      currentArtifact: current,
      command: ['node', 'build.mjs'],
      timeoutMs: 20_000,
      nodeModulesSource: modules,
    })
    const identity = await readReleaseIdentity(built.artifactDir)
    assert.equal(identity.content.hostd, currentIdentity.content.hostd)
    assert.equal(identity.content.schema, currentIdentity.content.schema)
    assert.equal(identity.content.bundle, currentIdentity.content.bundle)
    assert.equal(identity.content.buildRuntime, currentIdentity.content.buildRuntime)
    assert.notEqual(identity.content.shell, currentIdentity.content.shell)
    assert.match(await readFile(join(built.artifactDir, 'shell', 'index.html'), 'utf8'), /new-title/)
    assert.match(await readFile(join(built.artifactDir, 'shell', 'assets', 'app.js'), 'utf8'), /new-title/)
    const manifest = JSON.parse(await readFile(join(built.artifactDir, 'release.json'), 'utf8')) as { buildRuntime: { hash: string } }
    assert.equal(manifest.buildRuntime.hash, 'fixture-runtime')
    // 构建只写候选与 artifact：live repo 干净，live node_modules 未被替换。
    assert.equal(await git(['status', '--porcelain'], repo), '')
    assert.equal(await readFile(join(modules, 'stable-marker.txt'), 'utf8'), 'stable-deps\n')
  } finally {
    await rm(home, { recursive: true, force: true })
    await rm(repo, { recursive: true, force: true })
    await rm(artifactRoot, { recursive: true, force: true })
    await rm(modules, { recursive: true, force: true })
  }
})

test('a change touching hostd and the shell builds one artifact from the same worktree', async () => {
  const repo = await makeBuildRepo()
  // 混合改动的仓库：同时有 hostd 入口与 workspace 包，壳由 build.mjs 产出。
  await mkdir(join(repo, 'apps', 'hostd', 'src'), { recursive: true })
  await writeFile(join(repo, 'apps', 'hostd', 'src', 'bin.ts'), 'export const marker = "hostd-old"\n', 'utf8')
  await mkdir(join(repo, 'packages', 'demo', 'demo', 'src'), { recursive: true })
  await writeFile(join(repo, 'packages', 'demo', 'demo', 'package.json'), JSON.stringify({
    name: '@new-harness/demo',
    version: '0.0.0',
    type: 'module',
    main: 'src/index.ts',
  }), 'utf8')
  await writeFile(join(repo, 'packages', 'demo', 'demo', 'src', 'index.ts'), 'export const demo = "old"\n', 'utf8')
  await git(['add', '.'], repo)
  await git(['commit', '-q', '-m', 'mixed fixture'], repo)

  const home = await mkdtemp(join(tmpdir(), 'build-full-home-'))
  const artifactRoot = await mkdtemp(join(tmpdir(), 'build-full-current-'))
  const modules = await makeStableModules()
  const current = await makeCurrentArtifact(artifactRoot)
  const currentIdentity = await readReleaseIdentity(current)
  try {
    const entry = await createWorktree({ home, repo, id: 'cand-full' })
    await writeFile(join(entry.path, 'studio.txt'), 'mixed-shell\n', 'utf8')
    await writeFile(join(entry.path, 'packages', 'demo', 'demo', 'src', 'index.ts'), 'export const demo = "new"\n', 'utf8')
    const built = await buildFullArtifact({
      home,
      worktree: entry.path,
      currentArtifact: current,
      command: ['node', 'build.mjs'],
      timeoutMs: 20_000,
      nodeModulesSource: modules,
      // 夹具 hostd 入口不是真 hostd：装载检查由 world 构建自己的用例覆盖。
      checkCommand: ['node', '-e', '0'],
    })
    const identity = await readReleaseIdentity(built.artifactDir)
    // 一份 artifact 同时换了世界与壳：两者都来自这个 worktree。
    assert.notEqual(identity.content.hostd, currentIdentity.content.hostd)
    assert.notEqual(identity.content.shell, currentIdentity.content.shell)
    assert.equal(identity.content.schema, currentIdentity.content.schema)
    assert.match(await readFile(join(built.artifactDir, 'shell', 'index.html'), 'utf8'), /mixed-shell/)
    assert.match(await readFile(join(built.artifactDir, 'hostd', 'packages', 'demo', 'demo', 'src', 'index.ts'), 'utf8'), /"new"/)
    const manifest = JSON.parse(await readFile(join(built.artifactDir, 'release.json'), 'utf8')) as { name: string }
    assert.match(manifest.name, /^full-/)
  } finally {
    await rm(home, { recursive: true, force: true })
    await rm(repo, { recursive: true, force: true })
    await rm(artifactRoot, { recursive: true, force: true })
    await rm(modules, { recursive: true, force: true })
  }
})

test('shell artifact gets its own node_modules layer so tsx resolves', async () => {
  const repo = await makeBuildRepo()
  const home = await mkdtemp(join(tmpdir(), 'build-link-home-'))
  const artifactRoot = await mkdtemp(join(tmpdir(), 'build-link-current-'))
  const modules = await makeStableModules()
  const current = await makeCurrentArtifact(artifactRoot)
  const currentIdentity = await readReleaseIdentity(current)
  try {
    // 这个 current 的 hostd 没有 packages 目录：壳 artifact 复制后也没有候选包，
    // 只链稳定模块；这是壳构建必须接受的真实形态，不能因此失败或静默产出起不来的 artifact。
    assert.equal(await stat(join(current, 'hostd', 'packages')).catch(() => undefined), undefined)
    const entry = await createWorktree({ home, repo, id: 'cand-link' })
    await writeFile(join(entry.path, 'studio.txt'), 'linked-shell\n', 'utf8')
    const built = await buildShellArtifact({
      home,
      worktree: entry.path,
      currentArtifact: current,
      command: ['node', 'build.mjs'],
      timeoutMs: 20_000,
      nodeModulesSource: modules,
    })
    // 根解析层存在，launcher 能解析 tsx。
    assert.equal((await stat(join(built.artifactDir, 'node_modules', 'tsx', 'dist', 'cli.mjs'))).isFile(), true)
    // 解析层不进身份：hostd/schema/bundle 仍与 current 一致。
    const identity = await readReleaseIdentity(built.artifactDir)
    assert.equal(identity.content.hostd, currentIdentity.content.hostd)
    assert.equal(identity.content.schema, currentIdentity.content.schema)
    assert.equal(identity.content.bundle, currentIdentity.content.bundle)
    assert.notEqual(identity.content.shell, currentIdentity.content.shell)
  } finally {
    await rm(home, { recursive: true, force: true })
    await rm(repo, { recursive: true, force: true })
    await rm(artifactRoot, { recursive: true, force: true })
    await rm(modules, { recursive: true, force: true })
  }
})

test('build failures are explicit and leave no artifact behind', async () => {
  const repo = await makeBuildRepo()
  const home = await mkdtemp(join(tmpdir(), 'build-fail-home-'))
  const artifactRoot = await mkdtemp(join(tmpdir(), 'build-fail-current-'))
  const modules = await makeStableModules()
  const current = await makeCurrentArtifact(artifactRoot)
  try {
    const entry = await createWorktree({ home, repo, id: 'cand-fail' })
    const build = async (marker: string, timeoutMs = 20_000): Promise<never> => {
      await writeFile(join(entry.path, 'studio.txt'), `${marker}\n`, 'utf8')
      try {
        await buildShellArtifact({
          home,
          worktree: entry.path,
          currentArtifact: current,
          command: ['node', 'build.mjs'],
          timeoutMs,
          nodeModulesSource: modules,
        })
      } catch (error) {
        assert.ok(error instanceof BuildError)
        throw error
      }
      throw new Error('expected build to fail')
    }
    await assert.rejects(() => build('FAIL'), (error: unknown) => {
      assert.ok(error instanceof BuildError)
      assert.equal(error.code, 'build-failed')
      return true
    })
    await assert.rejects(() => build('NOOUTPUT'), (error: unknown) => {
      assert.ok(error instanceof BuildError)
      assert.equal(error.code, 'artifact-missing')
      return true
    })
    await assert.rejects(() => build('HANG', 400), (error: unknown) => {
      assert.ok(error instanceof BuildError)
      assert.equal(error.code, 'build-timeout')
      return true
    })
    // 失败不留下 artifact 目录。
    assert.deepEqual(await readdir(join(home, 'artifacts')).catch(() => []), [])
    // worktree 不在候选根里、目录不存在都明确失败。
    await assert.rejects(
      () => buildShellArtifact({ home, worktree: repo, currentArtifact: current, command: ['node', 'build.mjs'] }),
      (error: unknown) => error instanceof BuildError && error.code === 'worktree-outside',
    )
    await assert.rejects(
      () => buildShellArtifact({ home, worktree: join(home, 'worktrees', 'missing'), currentArtifact: current, command: ['node', 'build.mjs'] }),
      (error: unknown) => error instanceof BuildError && error.code === 'worktree-not-found',
    )
  } finally {
    await rm(home, { recursive: true, force: true })
    await rm(repo, { recursive: true, force: true })
    await rm(artifactRoot, { recursive: true, force: true })
    await rm(modules, { recursive: true, force: true })
  }
})

test('worktree → build → preview → keep → rollback, and a broken build creates no candidate', async () => {
  const repo = await makeBuildRepo()
  const home = await mkdtemp(join(tmpdir(), 'build-e2e-home-'))
  const artifactRoot = await mkdtemp(join(tmpdir(), 'build-e2e-current-'))
  const candidateRoot = await mkdtemp(join(tmpdir(), 'build-e2e-candidates-'))
  const modules = await makeStableModules()
  await mkdir(join(repo, 'node_modules'), { recursive: true })
  await writeFile(join(repo, 'node_modules', 'stable-marker.txt'), 'stable-deps\n', 'utf8')
  const current = await makeCurrentArtifact(artifactRoot, 'old-shell')
  await ensureHomeIdentity(home)
  await bootstrapSupervisor({ home, from: current, releaseRoot: artifactRoot })
  const controlPort = await freePort()
  const supervisor: Supervisor = await startSupervisor({
    home,
    releaseRoot: artifactRoot,
    candidateRoot,
    repo,
    buildCommand: ['node', 'build.mjs'],
    buildTimeoutMs: 20_000,
    controlPort,
    hostdPort: await freePort(),
    candidatePort: await freePort(),
    previewPort: await freePort(),
    bootTimeoutMs: 8_000,
  })
  const previousDist = process.env.HARNESS_DIST
  delete process.env.HARNESS_DIST
  let web: Awaited<ReturnType<typeof startWebHost>> | undefined
  try {
    web = await startWebHost({ port: 0, home, cwd: home, hostdUrl: supervisor.hostdUrl })
    assert.match(await (await fetch(web.url + '/')).text(), /old-shell/)
    const before = await control(controlPort, '/status')
    const hostdPid = before.body.hostd.pid as number

    const worktree = await control(controlPort, '/worktree', 'POST', { id: 'selfmod-e2e' })
    assert.equal(worktree.status, 200)
    const worktreePath = worktree.body.worktree.path as string
    // node_modules 稳定链接由 build service 负责；测试环境没有 live node_modules，直接给 build 脚本不需要。
    assert.equal((await stat(join(worktreePath, 'build.mjs'))).isFile(), true)

    await writeFile(join(worktreePath, 'studio.txt'), 'edited-by-agent\n', 'utf8')
    const candidate = await control(controlPort, '/candidate-shell', 'POST', { fromWorktree: 'selfmod-e2e' })
    assert.equal(candidate.status, 200, JSON.stringify(candidate.body))
    assert.match(candidate.body.build.releaseId, /^[0-9a-f]{16,}$/)
    const previewUrl = candidate.body.candidate.previewUrl as string
    const preview = await fetch(previewUrl + '/')
    assert.match(await preview.text(), /edited-by-agent/)

    const kept = await control(controlPort, '/candidate/keep', 'POST', {})
    assert.equal(kept.status, 200, JSON.stringify(kept.body))
    assert.equal(kept.body.current.releaseId, candidate.body.build.releaseId)
    // keep 把源码落回：HEAD 前进到候选提交，current 的 sourceCommit 就是它。
    const committed = await git(['rev-parse', 'HEAD'], repo)
    assert.equal(kept.body.current.sourceCommit, committed.trim())
    assert.equal(await git(['status', '--porcelain'], repo), '')
    assert.match(await (await fetch(web.url + '/')).text(), /edited-by-agent/)
    assert.equal((await control(controlPort, '/status')).body.hostd.pid, hostdPid)

    const rolled = await control(controlPort, '/rollback', 'POST', {})
    assert.equal(rolled.status, 200, JSON.stringify(rolled.body))
    // rollback 用一条 revert 提交把源码退回去，指针一起回去。
    assert.equal(rolled.body.commit, (await git(['rev-parse', 'HEAD'], repo)).trim())
    assert.match(await git(['log', '--oneline', '-1'], repo), /Revert/)
    assert.equal(await (await readFile(join(repo, 'studio.txt'), 'utf8')), 'old-shell\n')
    assert.match(await (await fetch(web.url + '/')).text(), /old-shell/)
    // rollback 用 live home 重启 hostd；失败候选不该再动它。
    const pidAfterRollback = (await control(controlPort, '/status')).body.hostd.pid as number

    // 坏语法（构建失败）：不产生候选，current 不变。
    await writeFile(join(worktreePath, 'studio.txt'), 'FAIL\n', 'utf8')
    const broken = await control(controlPort, '/candidate-shell', 'POST', { fromWorktree: 'selfmod-e2e' })
    assert.equal(broken.status, 500)
    assert.equal(broken.body.error.code, 'build-failed')
    const after = await control(controlPort, '/status')
    assert.equal(after.body.state.current.releaseId, before.body.state.current.releaseId)
    assert.equal(after.body.state.candidate, undefined)
    assert.equal(after.body.hostd.health, 'healthy')
    assert.equal(after.body.hostd.pid, pidAfterRollback)
    assert.match(await (await fetch(web.url + '/')).text(), /old-shell/)
  } finally {
    await web?.close()
    await supervisor.shutdown()
    if (previousDist === undefined) delete process.env.HARNESS_DIST
    else process.env.HARNESS_DIST = previousDist
    await rm(home, { recursive: true, force: true })
    await rm(repo, { recursive: true, force: true })
    await rm(artifactRoot, { recursive: true, force: true })
    await rm(candidateRoot, { recursive: true, force: true })
    await rm(modules, { recursive: true, force: true })
  }
})

test('首个 world 从源码构建：schema 与壳各有来源，装出来的 artifact 能被 bootstrap 认', async () => {
  const root = await mkdtemp(join(tmpdir(), 'first-world-'))
  const repo = join(root, 'repo')
  const modules = join(root, 'modules')
  const artifacts = join(root, 'releases')
  try {
    await mkdir(join(repo, 'apps', 'hostd', 'src'), { recursive: true })
    await writeFile(join(repo, 'apps', 'hostd', 'src', 'bin.ts'), 'export {}\n', 'utf8')
    await mkdir(join(repo, 'apps', 'studio', 'dist'), { recursive: true })
    await writeFile(join(repo, 'apps', 'studio', 'dist', 'index.html'), '<div id="root"></div>\n', 'utf8')
    await mkdir(join(repo, 'packages', 'core', 'record'), { recursive: true })
    await writeFile(join(repo, 'packages', 'core', 'record', 'package.json'), JSON.stringify({ name: '@new-harness/record' }), 'utf8')
    await writeFile(join(repo, 'packages', 'core', 'record', 'index.ts'), 'export {}\n', 'utf8')
    await mkdir(join(modules, 'tsx', 'dist'), { recursive: true })
    await writeFile(join(modules, 'tsx', 'package.json'), JSON.stringify({ name: 'tsx', version: '9.9.9' }), 'utf8')
    await writeFile(join(modules, 'tsx', 'dist', 'cli.mjs'), '// fixture\n', 'utf8')

    const built = await buildFirstWorldArtifact({
      repo,
      artifactsRoot: artifacts,
      shellDist: join(repo, 'apps', 'studio', 'dist'),
      nodeModulesSource: modules,
      // 夹具里的 hostd 入口不是真程序，装载检查换成一次空跑；组装本身照常。
      checkCommand: [process.execPath, '-e', 'process.exit(0)'],
    })

    assert.equal(built.manifest.name, `world-${built.id}`)
    // 首个 world 没有 current 可继承：schema 必须由产品写出来，而不是空目录。
    assert.equal(await readFile(join(built.artifactDir, 'schema', 'schema.json'), 'utf8'), firstWorldSchemaText())
    assert.equal(built.manifest.buildRuntime.tsx, '9.9.9')
    assert.ok(built.manifest.buildRuntime.hash.length > 0)
    // bootstrap 只认 release 根里的 artifact：装得进去才算首装成功。
    const release = await describeRelease(built.artifactDir)
    assert.equal(release.releaseId, built.releaseId)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('首个 world 缺壳产物时明确失败，不留半成品', async () => {
  const root = await mkdtemp(join(tmpdir(), 'first-world-missing-'))
  const repo = join(root, 'repo')
  try {
    await mkdir(join(repo, 'apps', 'hostd', 'src'), { recursive: true })
    await writeFile(join(repo, 'apps', 'hostd', 'src', 'bin.ts'), 'export {}\n', 'utf8')
    await mkdir(join(repo, 'packages', 'core', 'record'), { recursive: true })
    await writeFile(join(repo, 'packages', 'core', 'record', 'package.json'), JSON.stringify({ name: '@new-harness/record' }), 'utf8')
    await assert.rejects(
      () => buildFirstWorldArtifact({
        repo,
        artifactsRoot: join(root, 'releases'),
        shellDist: join(repo, 'apps', 'studio', 'dist'),
        nodeModulesSource: join(root, 'modules'),
      }),
      (error: unknown) => error instanceof BuildError && error.code === 'artifact-missing'
        && /build:studio/.test(error.message),
    )
    assert.deepEqual(await readdir(join(root, 'releases')).catch(() => []), [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
