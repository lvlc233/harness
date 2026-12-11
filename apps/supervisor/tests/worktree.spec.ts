import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import test from 'node:test'
import { Context } from 'cordis'
import ToolRegistry from '@new-harness/tools'
import { LocalShellProvider } from '@new-harness/shell-local'
import { LocalSandboxProvider } from '@new-harness/sandbox-local'
import { LocalSubprocessProvider } from '@new-harness/subprocess-local'
import { WindowsLowSandboxProvider } from '@new-harness/sandbox-windows-low'
import { WindowsLowSubprocessProvider } from '@new-harness/subprocess-windows-low'
import { LocalFsProvider } from '@new-harness/fs-local'
import { mountFsTools } from '@new-harness/tool-fs'
import { mountShellTool } from '@new-harness/tool-shell'
import { ensureHomeIdentity } from '@new-harness/home-paths'
import { WorktreeError, createWorktree, listWorktrees, removeWorktree } from '../src/worktree.ts'
import { bootstrapSupervisor, startSupervisor } from '../src/supervisor.ts'
import type { Supervisor } from '../src/supervisor.ts'

const run = promisify(execFile)

/**
 * 跑一条 git 命令。
 * @param args - 参数。
 * @param cwd - 目录。
 * @returns stdout。
 */
async function git(args: readonly string[], cwd?: string): Promise<string> {
  return (await run('git', [...(cwd === undefined ? [] : ['-C', cwd]), ...args])).stdout
}

/**
 * 造一个带一次提交的 git 仓库。
 * @returns 仓库目录。
 */
async function makeRepo(): Promise<string> {
  const repo = await mkdtemp(join(tmpdir(), 'worktree-repo-'))
  await git(['init', '-q'], repo)
  await writeFile(join(repo, '.gitignore'), 'node_modules/\ndist/\n', 'utf8')
  await git(['config', 'user.email', 'worker@example.com'], repo)
  await git(['config', 'user.name', 'worker'], repo)
  await git(['config', 'core.autocrlf', 'false'], repo)
  await writeFile(join(repo, 'README.md'), '# live workspace\n', 'utf8')
  await mkdir(join(repo, 'src'), { recursive: true })
  await writeFile(join(repo, 'src', 'main.js'), 'export const answer = 42\n', 'utf8')
  await git(['add', '.'], repo)
  await git(['commit', '-q', '-m', 'initial'], repo)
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
 * 取一个空闲端口。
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
 * 造一个 supervisor 用的 fixture artifact。
 * @param releaseRoot - release 根。
 * @param name - 目录名。
 * @param shellMarker - 壳标记。
 * @param hostdSource - hostd 入口源码。
 * @returns artifact 目录。
 */
async function makeArtifact(
  releaseRoot: string,
  name: string,
  shellMarker: string,
  hostdSource = `import { createServer } from 'node:http'
const args = process.argv.slice(2)
const port = Number(args[args.indexOf('--port') + 1])
const home = args[args.indexOf('--home') + 1]
const server = createServer((request, response) => {
  if (request.method === 'GET' && request.url === '/api/status') {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ sessionId: 'fixture', home, accepting: true }))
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
`,
): Promise<string> {
  const directory = join(releaseRoot, name)
  await mkdir(join(directory, 'hostd'), { recursive: true })
  await mkdir(join(directory, 'shell'), { recursive: true })
  await mkdir(join(directory, 'schema'), { recursive: true })
  await writeFile(join(directory, 'shell', 'index.html'), `<div id="shell">${shellMarker}</div>\n`, 'utf8')
  await writeFile(join(directory, 'schema', 'schema.json'), '{ "schemaVersion": "worktree-fixture" }\n', 'utf8')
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
  await writeFile(join(directory, 'hostd', 'server.mjs'), hostdSource, 'utf8')
  return directory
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
 * @param dirs - home/releaseRoot/candidateRoot/repo。
 * @returns supervisor 与控制端口。
 */
async function launch(dirs: { home: string; releaseRoot: string; candidateRoot: string; repo: string }): Promise<{ supervisor: Supervisor; controlPort: number }> {
  const controlPort = await freePort()
  const hostdPort = await freePort()
  const candidatePort = await freePort()
  const previewPort = await freePort()
  const supervisor = await startSupervisor({
    home: dirs.home,
    releaseRoot: dirs.releaseRoot,
    candidateRoot: dirs.candidateRoot,
    repo: dirs.repo,
    // 这些用例验证候选与指针；夹具仓库没有 tsconfig，类型检查由门槛自己的用例覆盖。
    keepGate: async () => [],
    controlPort,
    hostdPort,
    candidatePort,
    previewPort,
    bootTimeoutMs: 8_000,
  })
  return { supervisor, controlPort }
}

/**
 * 注册工具并执行一次。
 * @param ctx - context。
 * @param name - 工具名。
 * @param args - 参数。
 * @returns 结果。
 */
async function invoke(ctx: Context, name: string, args: Record<string, unknown>): Promise<{ isError?: boolean; content: string }> {
  const execution = await ctx.tools.execute([{ callId: 'c1', name, arguments: JSON.stringify(args) }])
  const result = execution.results[0]
  assert.ok(result !== undefined)
  return { isError: result.isError, content: result.content }
}

test('worktree create/list/remove leaves the live repository untouched and fails loudly', async () => {
  const repo = await makeRepo()
  const home = await mkdtemp(join(tmpdir(), 'worktree-home-'))
  try {
    const beforeStatus = await git(['status', '--porcelain'], repo)
    const beforeHead = (await git(['rev-parse', 'HEAD'], repo)).trim()
    const entry = await createWorktree({ home, repo, id: 'cand-1' })
    assert.equal(entry.branch, 'candidate/cand-1')
    assert.equal(entry.path, join(home, 'worktrees', 'cand-1'))
    assert.equal(entry.commit, beforeHead)
    assert.ok((await git(['branch', '--list', 'candidate/cand-1'], repo)).includes('candidate/cand-1'))
    assert.equal(await readFile(join(entry.path, 'src', 'main.js'), 'utf8'), 'export const answer = 42\n')
    // live repo 一个文件都没动：status 与 HEAD 都不变。
    assert.equal(await git(['status', '--porcelain'], repo), beforeStatus)
    assert.equal((await git(['rev-parse', 'HEAD'], repo)).trim(), beforeHead)

    // 候选里的修改只在候选里；live 的源文件不变。
    await writeFile(join(entry.path, 'src', 'main.js'), 'export const answer = 0\n', 'utf8')
    assert.equal(await readFile(join(repo, 'src', 'main.js'), 'utf8'), 'export const answer = 42\n')

    const listed = await listWorktrees(home)
    assert.equal(listed.length, 1)
    assert.equal(listed[0]?.present, true)
    assert.equal(listed[0]?.head, beforeHead)

    // 重复 id、非法 id、非 git 仓库都明确失败。
    await assert.rejects(() => createWorktree({ home, repo, id: 'cand-1' }), (error: unknown) => {
      assert.ok(error instanceof WorktreeError)
      assert.equal(error.code, 'worktree-conflict')
      return true
    })
    await assert.rejects(() => createWorktree({ home, repo, id: 'a/b' }), (error: unknown) => {
      assert.ok(error instanceof WorktreeError)
      assert.equal(error.code, 'invalid-id')
      return true
    })
    const notGit = await mkdtemp(join(tmpdir(), 'worktree-notgit-'))
    await assert.rejects(() => createWorktree({ home, repo: notGit, id: 'cand-x' }), (error: unknown) => {
      assert.ok(error instanceof WorktreeError)
      assert.equal(error.code, 'repo-not-git')
      return true
    })
    await rm(notGit, { recursive: true, force: true })
    await assert.rejects(() => removeWorktree({ home, repo, id: 'missing' }), (error: unknown) => {
      assert.ok(error instanceof WorktreeError)
      assert.equal(error.code, 'worktree-unknown')
      return true
    })

    // 目录被外力删掉：list 如实报 broken，remove 仍能清理 git 元数据与分支。
    await rm(entry.path, { recursive: true, force: true })
    const broken = await listWorktrees(home)
    assert.equal(broken[0]?.present, false)
    const removed = await removeWorktree({ home, repo, id: 'cand-1' })
    // node_modules 稳定链接在删除前被摘掉：目标目录内容不受影响。
    const protectedEntry = await createWorktree({ home, repo, id: 'cand-2' })
    const stableModules = await mkdtemp(join(tmpdir(), 'worktree-modules-'))
    await writeFile(join(stableModules, 'marker.txt'), 'stable\n', 'utf8')
    await symlink(stableModules, join(protectedEntry.path, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir')
    await removeWorktree({ home, repo, id: 'cand-2' })
    assert.equal(await readFile(join(stableModules, 'marker.txt'), 'utf8'), 'stable\n')
    await rm(stableModules, { recursive: true, force: true })
    assert.equal(removed.id, 'cand-1')
    assert.deepEqual(await listWorktrees(home), [])
    assert.equal(await readFile(join(repo, 'src', 'main.js'), 'utf8'), 'export const answer = 42\n')
  } finally {
    await rm(home, { recursive: true, force: true })
    await rm(repo, { recursive: true, force: true })
  }
})

test('self-modification session cwd=candidate can only write the candidate', async () => {
  const repo = await makeRepo()
  const home = await mkdtemp(join(tmpdir(), 'worktree-boundary-'))
  const entry = await createWorktree({ home, repo, id: 'cand-boundary' })
  const liveFile = join(repo, 'README.md')
  const liveWrite = join(repo, 'live-attack.txt').replaceAll('\\', '/')
  const ctx = new Context()
  try {
    await ctx.use(ToolRegistry)
    new WindowsLowSandboxProvider(ctx, { root: entry.path })
    new WindowsLowSubprocessProvider(ctx, { root: entry.path })
    new LocalShellProvider(ctx, { cwd: entry.path })
    new LocalFsProvider(ctx, { root: entry.path })
    mountShellTool(ctx, { cwd: entry.path, approve: () => true })
    mountFsTools(ctx, { cwd: entry.path })

    // 1) 写候选：成功。
    const inside = await invoke(ctx, 'run_command', { command: `node -e "require('fs').writeFileSync('candidate-write.txt','ok')"` })
    assert.equal(inside.isError, false)
    assert.equal(await readFile(join(entry.path, 'candidate-write.txt'), 'utf8'), 'ok')

    // 2) shell 写 live：OS 层拒绝，live 文件不出现。
    const attack = await invoke(ctx, 'run_command', {
      command: `node -e "require('fs').writeFileSync('${liveWrite}','x')"`,
    })
    assert.equal(attack.isError, true)
    assert.match(attack.content, /EPERM|operation not permitted/)
    assert.equal(await stat(liveWrite).then(() => 'exists').catch(() => 'absent'), 'absent')

    // 3) 读 live 仍然可以：自我修改会话需要看 live 的代码。
    const readLive = await invoke(ctx, 'run_command', {
      command: `node -e "process.stdout.write(require('fs').readFileSync('${liveFile.replaceAll('\\', '/')}','utf8'))"`,
    })
    assert.equal(readLive.isError, false)
    assert.match(readLive.content, /live workspace/)

    // 4) 文件工具：写候选成功，写 live（绝对路径逃逸）被拒。
    const fsInside = await invoke(ctx, 'write_file', { path: 'candidate-note.txt', content: 'from fs\n' })
    assert.equal(fsInside.isError, false)
    assert.equal(await readFile(join(entry.path, 'candidate-note.txt'), 'utf8'), 'from fs\n')
    const fsEscape = await invoke(ctx, 'write_file', { path: liveWrite, content: 'x' })
    assert.equal(fsEscape.isError, true)
    assert.match(fsEscape.content, /escape|outside|sandbox/)
    assert.equal(await stat(liveWrite).then(() => 'exists').catch(() => 'absent'), 'absent')

    // live 仓库本身仍干净。
    assert.equal(await git(['status', '--porcelain'], repo), '')
  } finally {
    await ctx.fiber.dispose()
    await rm(home, { recursive: true, force: true })
    await rm(repo, { recursive: true, force: true })
  }
})

test('a normal live session still writes the live workspace', async () => {
  const live = await mkdtemp(join(tmpdir(), 'worktree-live-'))
  const ctx = new Context()
  try {
    await ctx.use(ToolRegistry)
    new LocalSubprocessProvider(ctx)
    new LocalSandboxProvider(ctx, { root: live })
    new LocalShellProvider(ctx, { cwd: live })
    mountShellTool(ctx, { cwd: live, approve: () => true })
    const result = await invoke(ctx, 'run_command', { command: `node -e "require('fs').writeFileSync('normal.txt','live ok')"` })
    assert.equal(result.isError, false)
    assert.equal(await readFile(join(live, 'normal.txt'), 'utf8'), 'live ok')
  } finally {
    await ctx.fiber.dispose()
    await rm(live, { recursive: true, force: true })
  }
})

test('a broken candidate never switches or breaks the running current', async () => {
  const repo = await makeRepo()
  const home = await mkdtemp(join(tmpdir(), 'worktree-current-home-'))
  const releaseRoot = await mkdtemp(join(tmpdir(), 'worktree-current-releases-'))
  const candidateRoot = await mkdtemp(join(tmpdir(), 'worktree-current-candidates-'))
  const worldA = await makeArtifact(releaseRoot, 'world-a', 'shell-a')
  const worldB = await makeArtifact(releaseRoot, 'world-b', 'shell-b')
  const brokenHostd = await makeArtifact(releaseRoot, 'world-broken-hostd', 'shell-broken', 'export const broken = {\n')
  await mkdir(join(home, 'sessions'), { recursive: true })
  await writeFile(join(home, 'sessions', 's1.jsonl'), '{"session":"s1"}\n', 'utf8')
  await ensureHomeIdentity(home)
  await bootstrapSupervisor({ home, from: worldA, releaseRoot })
  const { supervisor, controlPort } = await launch({ home, releaseRoot, candidateRoot, repo })
  try {
    const currentBefore = await control(controlPort, '/status')
    const hostdPort = new URL(currentBefore.body.supervisor.hostdUrl).port
    assert.equal((await fetch(`http://127.0.0.1:${hostdPort}/api/status`)).status, 200)

    // worktree：agent 在候选里写出坏代码。
    const created = await control(controlPort, '/worktree', 'POST', { id: 'cand-broken' })
    assert.equal(created.status, 200)
    const worktreePath = created.body.worktree.path as string
    await writeFile(join(worktreePath, 'src', 'main.js'), 'export const broken = {\n', 'utf8')

    // 当前产品仍然可用：hostd 200、supervisor healthy、current artifact 不变。
    const afterEdit = await control(controlPort, '/status')
    assert.equal(afterEdit.body.hostd.health, 'healthy')
    assert.equal(afterEdit.body.state.current.releaseId, currentBefore.body.state.current.releaseId)
    assert.equal((await fetch(`http://127.0.0.1:${hostdPort}/api/status`)).status, 200)

    // 坏代码构建出来的 world 候选（hostd 语法错）启动失败：不切。
    const broken = await control(controlPort, '/candidate', 'POST', { from: brokenHostd, commit: await stageCommit(repo) })
    assert.notEqual(broken.status, 200)
    assert.equal(broken.body.error.code, 'boot-failed')
    const afterBroken = await control(controlPort, '/status')
    assert.equal(afterBroken.body.state.current.releaseId, currentBefore.body.state.current.releaseId)
    assert.equal(afterBroken.body.state.candidate, undefined)
    assert.equal(afterBroken.body.hostd.health, 'healthy')

    // 修好之后的壳候选可以 keep，再 rollback 回来；live home 不动。
    const shellCandidate = await control(controlPort, '/candidate-shell', 'POST', { from: worldB, commit: await stageCommit(repo) })
    assert.equal(shellCandidate.status, 200)
    const kept = await control(controlPort, '/candidate/keep', 'POST', {})
    assert.equal(kept.status, 200)
    assert.equal(kept.body.previous.releaseId, currentBefore.body.state.current.releaseId)
    const afterKeep = await control(controlPort, '/status')
    assert.notEqual(afterKeep.body.state.current.releaseId, currentBefore.body.state.current.releaseId)
    const rolled = await control(controlPort, '/rollback', 'POST', {})
    assert.equal(rolled.status, 200)
    assert.equal(rolled.body.current.releaseId, currentBefore.body.state.current.releaseId)
    assert.equal((await fetch(`http://127.0.0.1:${hostdPort}/api/status`)).status, 200)

    // 候选删掉后 live repo 仍然干净。
    const removedWorktree = await control(controlPort, '/worktree/remove', 'POST', { id: 'cand-broken' })
    assert.equal(removedWorktree.status, 200)
    assert.equal(await git(['status', '--porcelain'], repo), '')
  } finally {
    await supervisor.shutdown()
    await rm(home, { recursive: true, force: true })
    await rm(releaseRoot, { recursive: true, force: true })
    await rm(candidateRoot, { recursive: true, force: true })
    await rm(repo, { recursive: true, force: true })
  }
})
