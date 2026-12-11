/**
 * supervisor 重启后的候选恢复契约。
 *
 * - shell 候选：重新起只读预览（指向 current hostd），保留 state.candidate；
 * - world 候选：校验 artifact 仍在、身份没变，scratch home 缺失就重建，再 boot
 *   候选 hostd 并起读写预览；
 * - 恢复失败（artifact 丢失/内容变化）：明确清理并记 `candidate-recovery-failed`，
 *   不留不可用候选与 scratch。
 *
 * 每个用例都用真 supervisor + 真子进程 hostd；重启时换新端口，顺便证明恢复会
 * 按本次运行重算 url/port，而不是沿用崩溃前写入 state.json 的旧端口。
 */

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createServer } from 'node:net'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { ensureHomeIdentity } from '@new-harness/home-paths'
import { bootstrapSupervisor, describeRelease, readSupervisorState, startSupervisor } from '../src/supervisor.ts'
import type { Supervisor } from '../src/supervisor.ts'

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

/**
 * 生成 fixture hostd 源码：只有 `/api/status`。
 * @param comment - 追加到源码里的注释；用来让两份 artifact 的 hostd 内容不同。
 * @returns 源码。
 */
function serverSource(comment: string): string {
  return `import { createServer } from 'node:http'
${comment === '' ? '' : `// ${comment}\n`}const args = process.argv.slice(2)
const port = Number(args[args.indexOf('--port') + 1])
const home = args[args.indexOf('--home') + 1]
const server = createServer((request, response) => {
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
 * 造一份最小 release artifact。
 *
 * 两份 artifact 只要 `comment` 相同、schema 相同，它们的 hostd/schema/bundle/
 * buildRuntime 内容就完全一致——这是「只换 shell」候选的前提。
 * @param releaseRoot - release 根。
 * @param name - 目录名与发布名，同时写进 shell 内容。
 * @param comment - hostd 源码里的注释，用来造内容差异。
 * @returns artifact 目录。
 */
async function makeArtifact(releaseRoot: string, name: string, comment: string): Promise<string> {
  const directory = join(releaseRoot, name)
  await mkdir(join(directory, 'hostd'), { recursive: true })
  await mkdir(join(directory, 'shell'), { recursive: true })
  await mkdir(join(directory, 'schema'), { recursive: true })
  await writeFile(join(directory, 'shell', 'index.html'), `<div id="root">${name}</div>\n`, 'utf8')
  await writeFile(join(directory, 'schema', 'schema.json'), '{ "schemaVersion": "resume-fixture" }\n', 'utf8')
  await writeFile(join(directory, 'release.json'), JSON.stringify({
    name,
    hostd: 'hostd',
    hostdEntry: 'server.mjs',
    shell: 'shell',
    schema: 'schema',
    bundle: [],
    entry: 'index.html',
    buildRuntime: { node: 'fixture', tsx: 'fixture', hash: 'resume-fixture' },
  }), 'utf8')
  await writeFile(join(directory, 'hostd', 'server.mjs'), serverSource(comment), 'utf8')
  return directory
}

/**
 * 造临时 home、release 根与候选根；home 带身份文件与一点 live 数据。
 * @param prefix - 目录前缀。
 * @returns 目录。
 */
async function makeDirs(prefix: string): Promise<{ home: string; releaseRoot: string; candidateRoot: string }> {
  const home = await mkdtemp(join(tmpdir(), `${prefix}-home-`))
  await mkdir(join(home, 'sessions'), { recursive: true })
  await writeFile(join(home, 'sessions', 's1.jsonl'), '{"session":"s1"}\n', 'utf8')
  await ensureHomeIdentity(home)
  return {
    home,
    releaseRoot: await mkdtemp(join(tmpdir(), `${prefix}-releases-`)),
    candidateRoot: await mkdtemp(join(tmpdir(), `${prefix}-candidates-`)),
  }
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
  const repo = await mkdtemp(join(tmpdir(), 'resume-repo-'))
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
 * 起一个 supervisor，端口每次新取。
 * @param options - home、release 根与候选根。
 * @returns supervisor 与控制端口。
 */
async function launch(options: {
  readonly home: string
  readonly releaseRoot: string
  readonly candidateRoot: string
  readonly repo: string
}): Promise<{ supervisor: Supervisor; controlPort: number }> {
  const controlPort = await freePort()
  const supervisor = await startSupervisor({
    home: options.home,
    releaseRoot: options.releaseRoot,
    candidateRoot: options.candidateRoot,
    repo: options.repo,
    // 这些用例验证候选恢复，不验证门槛内容；门槛由默认实现自己的用例覆盖。
    keepGate: async () => [],
    controlPort,
    hostdPort: await freePort(),
    candidatePort: await freePort(),
    previewPort: await freePort(),
    bootTimeoutMs: 15_000,
  })
  return { supervisor, controlPort }
}

/**
 * 直连 supervisor 控制面。
 * @param port - 控制端口。
 * @param path - 路径。
 * @param body - JSON 体；给出时用 POST。
 * @returns 状态与 JSON。
 */
async function control(port: number, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  })
  const text = await response.text()
  return { status: response.status, body: text === '' ? undefined : JSON.parse(text) }
}

/**
 * 断言一个 preview 是健康的（preview-shell 的 `/shell-health`）。
 * @param previewUrl - 预览地址。
 */
async function assertPreviewHealthy(previewUrl: string): Promise<void> {
  const response = await fetch(`${previewUrl}/shell-health`)
  const body = await response.json() as { ok?: unknown }
  assert.equal(response.ok, true, `preview ${previewUrl} is not reachable`)
  assert.equal(body.ok, true, `preview ${previewUrl} reported an unhealthy shell`)
}

test('1) world 候选在重启后被恢复：/candidate 非空、候选 hostd 与 preview 健康、keep 可用', async () => {
  const repo = await makeRepo()
  const { home, releaseRoot, candidateRoot } = await makeDirs('resume-world')
  const worldA = await makeArtifact(releaseRoot, 'world-a', '')
  const worldB = await makeArtifact(releaseRoot, 'world-b', 'candidate hostd content')
  await bootstrapSupervisor({ home, from: worldA, releaseRoot })
  const first = await launch({ home, releaseRoot, candidateRoot, repo })
  let resumed: Supervisor | undefined
  let secondControl = 0
  try {
    const created = await control(first.controlPort, '/candidate', { from: worldB, commit: await stageCommit(repo) })
    assert.equal(created.status, 200, JSON.stringify(created.body))
    const candidate = created.body.candidate as { id: string; previewUrl: string; release: { releaseId: string } }
    await assertPreviewHealthy(candidate.previewUrl)

    // 正常关闭：进程都停了，但 state.json 里仍然留着候选。
    await first.supervisor.shutdown()
    const persisted = await readSupervisorState(home)
    assert.equal(persisted?.candidate?.id, candidate.id)
    // scratch home 被外力删掉：恢复时必须重建空目录再 boot 候选 hostd。
    const scratch = join(candidateRoot, candidate.id, 'home')
    await rm(join(candidateRoot, candidate.id), { recursive: true, force: true })

    const restarted = await launch({ home, releaseRoot, candidateRoot, repo })
    resumed = restarted.supervisor
    secondControl = restarted.controlPort

    const afterRestart = await control(secondControl, '/candidate')
    assert.equal(afterRestart.status, 200)
    assert.equal(afterRestart.body.candidate?.id, candidate.id, '重启后候选应当被恢复而不是丢弃')
    assert.equal(afterRestart.body.candidate?.kind, 'world')
    assert.equal(afterRestart.body.candidate?.release.releaseId, candidate.release.releaseId)
    assert.equal(afterRestart.body.candidate?.home, undefined, '候选引用不带 home')
    await assertPreviewHealthy(afterRestart.body.candidate?.previewUrl as string)
    // scratch home 重建为空目录 + 身份文件；没有 live 的会话。
    assert.deepEqual(await readdir(scratch), ['home.json'])
    assert.equal(await stat(join(scratch, 'sessions')).then(() => 'exists').catch(() => 'gone'), 'gone')
    // 候选 hostd 真的重新起来了，且跑在重建的 scratch 上。
    assert.equal(afterRestart.body.hostd?.health, 'healthy')
    const candidateStatus = await (await fetch(`${afterRestart.body.candidate?.url as string}/api/status`)).json() as { home: string }
    assert.equal(candidateStatus.home, scratch)
    const status = await control(secondControl, '/status')
    assert.equal(status.body.state.candidate?.id, candidate.id)
    assert.equal(status.body.candidateHostd?.health, 'healthy')
    assert.ok(
      (status.body.state.journal as { action: string }[]).some((entry) => entry.action === 'candidate-resume'),
      'journal 应当记录 candidate-resume',
    )

    // keep 照旧：current 换成候选 release，候选清空。
    const kept = await control(secondControl, '/candidate/keep', {})
    assert.equal(kept.status, 200, JSON.stringify(kept.body))
    assert.equal(kept.body.current.releaseId, candidate.release.releaseId)
    const finalStatus = await control(secondControl, '/status')
    assert.equal(finalStatus.body.state.candidate, undefined)
  } finally {
    await resumed?.shutdown().catch(() => undefined)
    await rm(home, { recursive: true, force: true })
    await rm(releaseRoot, { recursive: true, force: true })
    await rm(candidateRoot, { recursive: true, force: true })
  }
})

test('2) shell 候选在重启后被恢复：只读 preview 健康、cancel 可用、current 不动', async () => {
  const repo = await makeRepo()
  const { home, releaseRoot, candidateRoot } = await makeDirs('resume-shell')
  const shellA = await makeArtifact(releaseRoot, 'shell-a', '')
  // 与 shell-a 只差 shell 内容：hostd/schema/buildRuntime 完全一致。
  const shellB = await makeArtifact(releaseRoot, 'shell-b', '')
  await bootstrapSupervisor({ home, from: shellA, releaseRoot })
  const first = await launch({ home, releaseRoot, candidateRoot, repo })
  let resumed: Supervisor | undefined
  try {
    const created = await control(first.controlPort, '/candidate-shell', { from: shellB, commit: await stageCommit(repo) })
    assert.equal(created.status, 200, JSON.stringify(created.body))
    const candidate = created.body.candidate as { id: string; kind: string; previewUrl: string }
    assert.equal(candidate.kind, 'shell')
    await assertPreviewHealthy(candidate.previewUrl)

    await first.supervisor.shutdown()
    const restarted = await launch({ home, releaseRoot, candidateRoot, repo })
    resumed = restarted.supervisor

    const afterRestart = await control(restarted.controlPort, '/candidate')
    assert.equal(afterRestart.body.candidate?.id, candidate.id, 'shell 候选重启后应当保留')
    assert.equal(afterRestart.body.candidate?.kind, 'shell')
    await assertPreviewHealthy(afterRestart.body.candidate?.previewUrl as string)
    const status = await control(restarted.controlPort, '/status')
    assert.ok((status.body.state.journal as { action: string }[]).some((entry) => entry.action === 'candidate-resume'))
    // shell 候选没有独立 hostd。
    assert.equal(status.body.candidateHostd, null)

    const cancelled = await control(restarted.controlPort, '/candidate/cancel', {})
    assert.equal(cancelled.status, 200)
    const finalStatus = await control(restarted.controlPort, '/status')
    assert.equal(finalStatus.body.state.candidate, undefined)
    assert.equal(finalStatus.body.state.current.releaseId, (await describeRelease(shellA)).releaseId)
  } finally {
    await resumed?.shutdown().catch(() => undefined)
    await rm(home, { recursive: true, force: true })
    await rm(releaseRoot, { recursive: true, force: true })
    await rm(candidateRoot, { recursive: true, force: true })
  }
})

test('3) artifact 丢失时候选无法恢复：明确清理、记 candidate-recovery-failed、删 scratch', async () => {
  const repo = await makeRepo()
  const { home, releaseRoot, candidateRoot } = await makeDirs('resume-fail')
  const worldA = await makeArtifact(releaseRoot, 'world-a', '')
  const worldB = await makeArtifact(releaseRoot, 'world-b', 'candidate hostd content')
  await bootstrapSupervisor({ home, from: worldA, releaseRoot })
  const first = await launch({ home, releaseRoot, candidateRoot, repo })
  let resumed: Supervisor | undefined
  try {
    const created = await control(first.controlPort, '/candidate', { from: worldB, commit: await stageCommit(repo) })
    assert.equal(created.status, 200)
    const candidate = created.body.candidate as { id: string; release: { directory: string } }
    const scratch = join(candidateRoot, candidate.id, 'home')
    assert.equal(await stat(scratch).then((info) => info.isDirectory()), true)
    await first.supervisor.shutdown()

    // 候选 artifact 被外力删掉：恢复必须失败并清理。
    await rm(candidate.release.directory, { recursive: true, force: true })

    const restarted = await launch({ home, releaseRoot, candidateRoot, repo })
    resumed = restarted.supervisor
    const afterRestart = await control(restarted.controlPort, '/candidate')
    assert.equal(afterRestart.body.candidate, null)
    const status = await control(restarted.controlPort, '/status')
    assert.equal(status.body.state.candidate, undefined)
    assert.equal(status.body.candidateHostd, null)
    const failed = (status.body.state.journal as { action: string; outcome: string; error?: string }[])
      .filter((entry) => entry.action === 'candidate-recovery-failed')
    assert.equal(failed.length, 1)
    assert.equal(failed[0]?.outcome, 'failed')
    assert.match(String(failed[0]?.error), /release/)
    // 清理过：整个候选 scratch 目录不再留下。
    assert.equal(await stat(join(candidateRoot, candidate.id)).then(() => 'exists').catch(() => 'gone'), 'gone')
    // 没有候选也能继续用：current 仍健康。
    assert.equal((await control(restarted.controlPort, '/status')).body.hostd.health, 'healthy')
  } finally {
    await resumed?.shutdown().catch(() => undefined)
    await rm(home, { recursive: true, force: true })
    await rm(releaseRoot, { recursive: true, force: true })
    await rm(candidateRoot, { recursive: true, force: true })
  }
})

test('4) 重启恢复不重复建候选：服务端拒绝第二个候选，状态里只有一个', async () => {
  const repo = await makeRepo()
  const { home, releaseRoot, candidateRoot } = await makeDirs('resume-single')
  const worldA = await makeArtifact(releaseRoot, 'world-a', '')
  const worldB = await makeArtifact(releaseRoot, 'world-b', 'candidate hostd content')
  await bootstrapSupervisor({ home, from: worldA, releaseRoot })
  const first = await launch({ home, releaseRoot, candidateRoot, repo })
  let resumed: Supervisor | undefined
  try {
    const created = await control(first.controlPort, '/candidate', { from: worldB, commit: await stageCommit(repo) })
    assert.equal(created.status, 200)
    await first.supervisor.shutdown()
    const restarted = await launch({ home, releaseRoot, candidateRoot, repo })
    resumed = restarted.supervisor

    const again = await control(restarted.controlPort, '/candidate', { from: worldB, commit: await stageCommit(repo) })
    assert.equal(again.status, 409)
    assert.equal(again.body.error.code, 'candidate-exists')
    const state = JSON.parse(await readFile(join(home, 'supervisor', 'state.json'), 'utf8')) as {
      candidate?: { id: string }
    }
    assert.equal(state.candidate?.id, created.body.candidate.id)
  } finally {
    await resumed?.shutdown().catch(() => undefined)
    await rm(home, { recursive: true, force: true })
    await rm(releaseRoot, { recursive: true, force: true })
    await rm(candidateRoot, { recursive: true, force: true })
  }
})
