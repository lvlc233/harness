import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import test from 'node:test'
import { Context } from 'cordis'
import ToolRegistry from '@new-harness/tools'
import { SelfModifyTool } from '@new-harness/tool-self-modify'
import { bootstrapSupervisor, startSupervisor } from '../src/supervisor.ts'
import type { Supervisor } from '../src/supervisor.ts'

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

/** 子 agent 脚本：记录 argv/env，再按 instruction 改候选 worktree。 */
const CHILD_SCRIPT = `import { appendFile, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
const [worktree, instruction] = process.argv.slice(2)
const probe = process.env.SELF_MODIFY_PROBE
const argv = process.argv.slice(2)
if (probe !== undefined) {
  await appendFile(probe, JSON.stringify({
    argv,
    envKey: process.env.DEEPSEEK_API_KEY ?? null,
    keyInArgv: argv.some((value) => value.includes('sk-test-secret')),
  }) + '\\n', 'utf8')
}
const edit = async (relative, marker) => {
  await mkdir(join(worktree, relative, '..'), { recursive: true }).catch(() => undefined)
  await writeFile(join(worktree, relative), marker, 'utf8')
}
if (instruction.includes('FAIL')) {
  console.error('child agent failed on purpose')
  process.exit(1)
}
if (instruction.includes('WORLD')) {
  await edit('packages/example/example-lib/src/index.ts', "export const exampleMarker = 'pkg-v2'\\n")
} else if (instruction.includes('SHELL')) {
  await edit('apps/studio/shell.txt', 'shell-candidate\\n')
} else if (instruction.includes('BROKEN')) {
  await edit('packages/example/example-lib/src/index.ts', 'export const broken = {\\n')
} else {
  console.error('unknown instruction')
  process.exit(1)
}
console.log('child agent edited ' + worktree)
`

/** fixture shell 构建脚本。 */
const BUILD_SCRIPT = `import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
const marker = (await readFile('apps/studio/shell.txt', 'utf8')).trim()
await mkdir(join('apps', 'studio', 'dist', 'assets'), { recursive: true })
await writeFile(join('apps', 'studio', 'dist', 'index.html'), '<!doctype html><html><head><title>' + marker + '</title></head><body>' + marker + '</body></html>\\n', 'utf8')
await writeFile(join('apps', 'studio', 'dist', 'assets', 'app.js'), 'console.log(' + JSON.stringify(marker) + ')\\n', 'utf8')
`

/**
 * fixture hostd 源码。
 * @returns TypeScript 源码。
 */
function hostdSource(): string {
  return `import { createServer } from 'node:http'
import { exampleMarker } from '@new-harness/example-lib'
if (process.argv.includes('--help')) { process.stdout.write('fixture hostd\\n'); process.exit(0) }
const args = process.argv.slice(2)
const port = Number(args[args.indexOf('--port') + 1])
const home = args[args.indexOf('--home') + 1]
const state = { frozen: false }
const server = createServer((request, response) => {
  const send = (status: number, body: unknown) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(body)) }
  if (request.method === 'GET' && request.url === '/api/status') { send(200, { sessionId: 'candidate-hostd', home, pkg: exampleMarker, accepting: true, frozen: state.frozen }); return }
  if (request.method === 'POST' && request.url === '/api/home/freeze') { state.frozen = true; send(200, { frozen: true }); return }
  if (request.method === 'POST' && request.url === '/api/home/unfreeze') { state.frozen = false; send(200, { frozen: false }); return }
  send(404, { error: 'not found' })
})
server.listen(port, '127.0.0.1', () => process.stdout.write('fixture hostd listening\\n'))
`
}

/**
 * 造 fixture git 仓库。
 * @returns 仓库目录。
 */
async function makeRepo(): Promise<string> {
  const repo = await mkdtemp(join(tmpdir(), 'selfmod-model-repo-'))
  await git(['init', '-q'], repo)
  await git(['config', 'user.email', 'worker@example.com'], repo)
  await git(['config', 'user.name', 'worker'], repo)
  await git(['config', 'core.autocrlf', 'false'], repo)
  await mkdir(join(repo, 'apps', 'hostd', 'src'), { recursive: true })
  await mkdir(join(repo, 'apps', 'studio'), { recursive: true })
  await mkdir(join(repo, 'packages', 'example', 'example-lib', 'src'), { recursive: true })
  await writeFile(join(repo, 'apps', 'hostd', 'src', 'bin.ts'), hostdSource(), 'utf8')
  await writeFile(join(repo, 'apps', 'studio', 'shell.txt'), 'shell-current\n', 'utf8')
  await writeFile(join(repo, 'build.mjs'), BUILD_SCRIPT, 'utf8')
  await writeFile(join(repo, 'child.mjs'), CHILD_SCRIPT, 'utf8')
  await writeFile(join(repo, 'packages', 'example', 'example-lib', 'package.json'), JSON.stringify({
    name: '@new-harness/example-lib',
    version: '0.0.0',
    private: true,
    type: 'module',
    exports: { '.': './src/index.ts' },
  }, null, 2), 'utf8')
  await writeFile(join(repo, 'packages', 'example', 'example-lib', 'src', 'index.ts'), "export const exampleMarker = 'pkg-v1'\n", 'utf8')
  await git(['add', '.'], repo)
  await git(['commit', '-q', '-m', 'self-modify model fixture'], repo)
  return repo
}

/**
 * 造 current artifact。
 * @param root - 根。
 * @returns 目录。
 */
async function makeCurrent(root: string): Promise<string> {
  const directory = join(root, 'current')
  await mkdir(join(directory, 'hostd'), { recursive: true })
  await mkdir(join(directory, 'schema'), { recursive: true })
  await mkdir(join(directory, 'shell'), { recursive: true })
  await writeFile(join(directory, 'hostd', 'server.mjs'), `import { createServer } from 'node:http'
const args = process.argv.slice(2)
const port = Number(args[args.indexOf('--port') + 1])
const home = args[args.indexOf('--home') + 1]
const state = { frozen: false }
const server = createServer((request, response) => {
  const send = (status, body) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(body)) }
  if (request.method === 'GET' && request.url === '/api/status') { send(200, { sessionId: 'current-hostd', home, pkg: 'pkg-v1', accepting: true, frozen: state.frozen }); return }
  if (request.method === 'POST' && request.url === '/api/home/freeze') { state.frozen = true; send(200, { frozen: true }); return }
  if (request.method === 'POST' && request.url === '/api/home/unfreeze') { state.frozen = false; send(200, { frozen: false }); return }
  send(404, { error: 'not found' })
})
server.listen(port, '127.0.0.1', () => process.stdout.write('current fixture hostd listening\\n'))
`, 'utf8')
  await writeFile(join(directory, 'schema', 'schema.json'), '{ "schemaVersion": "selfmod-model-fixture" }\n', 'utf8')
  await writeFile(join(directory, 'shell', 'index.html'), '<div id="shell">shell-current</div>\n', 'utf8')
  await writeFile(join(directory, 'release.json'), JSON.stringify({
    name: 'current-world',
    hostd: 'hostd',
    hostdEntry: 'server.mjs',
    shell: 'shell',
    schema: 'schema',
    bundle: [],
    entry: 'index.html',
    buildRuntime: { node: 'fixture-node', tsx: 'fixture-tsx', hash: 'selfmod-model-runtime' },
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
 * 注册工具并执行一次。
 * @param ctx - context。
 * @param name - 工具名。
 * @param args - 参数。
 * @returns 结果。
 */
async function invoke(ctx: Context, name: string, args: Record<string, unknown> = {}): Promise<{ isError?: boolean; content: string }> {
  const execution = await ctx.tools.execute([{ callId: 'c1', name, arguments: JSON.stringify(args) }])
  const result = execution.results[0]
  assert.ok(result !== undefined, `tool ${name} produced no result`)
  return { isError: result.isError, content: result.content }
}

/**
 * 从工具输出里取 JSON。
 * @param content - 工具输出。
 * @returns 解析后的对象。
 */
function parseOutput(content: string): Record<string, any> {
  const start = content.indexOf('{')
  assert.ok(start >= 0, `tool output is not JSON: ${content.slice(0, 200)}`)
  return JSON.parse(content.slice(start)) as Record<string, any>
}

/**
 * 读子进程探针记录。
 * @param file - 探针文件。
 * @returns 最后一次记录。
 */
async function readProbe(file: string): Promise<{ argv: string[]; envKey: string | null; keyInArgv: boolean }> {
  const text = await readFile(file, 'utf8')
  const lines = text.split(/\r?\n/).filter((line) => line.trim() !== '')
  return JSON.parse(lines[lines.length - 1]!) as { argv: string[]; envKey: string | null; keyInArgv: boolean }
}

test('self_modify inherits parent provider/model; key stays in env only', async () => {
  const repo = await makeRepo()
  const home = await mkdtemp(join(tmpdir(), 'selfmod-model-home-'))
  const artifactRoot = await mkdtemp(join(tmpdir(), 'selfmod-model-current-'))
  const candidateRoot = await mkdtemp(join(tmpdir(), 'selfmod-model-candidates-'))
  const current = await makeCurrent(artifactRoot)
  await mkdir(join(home, 'sessions'), { recursive: true })
  await writeFile(join(home, 'sessions', 's1.jsonl'), '{"session":"s1"}\n', 'utf8')
  await symlink(resolve('node_modules'), join(repo, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir').catch(() => undefined)
  await bootstrapSupervisor({ home, from: current, releaseRoot: artifactRoot })
  const probe = join(artifactRoot, 'child-probe.jsonl')
  const secret = 'sk-test-secret-model-inherit'
  process.env.SELF_MODIFY_PROBE = probe
  process.env.DEEPSEEK_API_KEY = secret
  const controlPort = await freePort()
  const hostdPort = await freePort()
  const supervisor: Supervisor = await startSupervisor({
    home,
    releaseRoot: artifactRoot,
    candidateRoot,
    repo,
    controlPort,
    hostdPort,
    candidatePort: await freePort(),
    previewPort: await freePort(),
    bootTimeoutMs: 30_000,
    buildTimeoutMs: 90_000,
    buildCommand: ['node', 'build.mjs'],
    buildOutput: 'apps/studio/dist',
    selfModifyCommand: ['node', join(repo, 'child.mjs'), '{{worktree}}', '{{instruction}}', '{{provider-args}}', '{{model-args}}'],
  })
  const previousUrl = process.env.HARNESS_SUPERVISOR_URL
  process.env.HARNESS_SUPERVISOR_URL = supervisor.controlUrl
  const ctx = new Context()
  try {
    await ctx.use(ToolRegistry)
    new SelfModifyTool(ctx, { selection: { provider: 'deepseek', model: 'deepseek-chat' } })

    // 默认继承父 selection：子命令带 --provider/--model；key 只在 env。
    const world = await invoke(ctx, 'self_modify', { instruction: 'WORLD change package' })
    assert.equal(world.isError, false, world.content)
    const worldOutput = parseOutput(world.content)
    assert.equal(worldOutput.selection.provider, 'deepseek')
    assert.equal(worldOutput.selection.model, 'deepseek-chat')
    const worldProbe = await readProbe(probe)
    assert.deepEqual(worldProbe.argv.slice(-4), ['--provider', 'deepseek', '--model', 'deepseek-chat'])
    assert.equal(worldProbe.envKey, secret)
    assert.equal(worldProbe.keyInArgv, false)
    assert.equal(world.content.includes(secret), false)
    await invoke(ctx, 'self_modify_keep')
    await controlCall(controlPort, '/rollback', { confirm: true })

    // 显式覆盖 provider/model。
    const overridden = await invoke(ctx, 'self_modify', { instruction: 'SHELL change copy', provider: 'alt-provider', model: 'alt-model' })
    assert.equal(overridden.isError, false, overridden.content)
    const overriddenProbe = await readProbe(probe)
    assert.deepEqual(overriddenProbe.argv.slice(-4), ['--provider', 'alt-provider', '--model', 'alt-model'])
    assert.equal(overriddenProbe.keyInArgv, false)
    await invoke(ctx, 'self_modify_cancel')

    // 没有 selection：不传 --provider/--model，不硬编码 deepseek。
    // 坏构建仍然不产候选，current 不变。
    const broken = await invoke(ctx, 'self_modify', { instruction: 'BROKEN package' })
    assert.equal(broken.isError, true)
    assert.match(broken.content, /build-failed/)
    const status = await controlCall(controlPort, '/status')
    assert.equal(status.body.state.candidate, undefined)
    assert.equal((await (await fetch(`http://127.0.0.1:${hostdPort}/api/status`)).json() as { pkg: string }).pkg, 'pkg-v1')

    await ctx.fiber.dispose()
    const plainCtx = new Context()
    await plainCtx.use(ToolRegistry)
    new SelfModifyTool(plainCtx)
    try {
      const plain = await invoke(plainCtx, 'self_modify', { instruction: 'SHELL no selection' })
      assert.equal(plain.isError, false, plain.content)
      const plainProbe = await readProbe(probe)
      assert.equal(plainProbe.argv.includes('--provider'), false)
      assert.equal(plainProbe.argv.includes('--model'), false)
      assert.equal(plainProbe.argv.includes('deepseek'), false)
      assert.equal(plainProbe.envKey, secret)
      await invoke(plainCtx, 'self_modify_cancel')
    } finally {
      await plainCtx.fiber.dispose()
    }

    // key 不写进 supervisor state。
    const stateText = await readFile(join(home, 'supervisor', 'state.json'), 'utf8')
    assert.equal(stateText.includes(secret), false)

  } finally {
    await ctx.fiber.dispose()
    delete process.env.SELF_MODIFY_PROBE
    delete process.env.DEEPSEEK_API_KEY
    if (previousUrl === undefined) delete process.env.HARNESS_SUPERVISOR_URL
    else process.env.HARNESS_SUPERVISOR_URL = previousUrl
    await supervisor.shutdown()
    await rm(home, { recursive: true, force: true })
    await rm(repo, { recursive: true, force: true })
    await rm(artifactRoot, { recursive: true, force: true })
    await rm(candidateRoot, { recursive: true, force: true })
  }
})

/**
 * 直连 supervisor 控制面。
 * @param port - 控制端口。
 * @param path - 路径。
 * @param body - JSON 体。
 * @returns 状态与 JSON。
 */
async function controlCall(port: number, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  })
  const text = await response.text()
  return { status: response.status, body: text === '' ? undefined : JSON.parse(text) }
}
