import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url))
const webBin = join(repoRoot, 'apps', 'web', 'src', 'bin.ts')
const cliBin = join(repoRoot, 'apps', 'cli', 'src', 'bin.ts')
const HARNESS_DIST_MARKER = 'web host acceptance fixture'

interface HostFixture {
  root: string
  home: string
  cwd: string
  dist: string
  base: string
  child: ReturnType<typeof spawn>
  output(): string
  dispose(): Promise<void>
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

function childEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra }
  delete env.DEEPSEEK_API_KEY
  delete env.HARNESS_WEB_TOKEN
  return env
}

async function makeRoot(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix))
}

// 真实 web host：临时 home/cwd + HARNESS_DIST 夹具（带 index.html），--port 0 由宿主分配端口。
async function startWebHost(prefix: string): Promise<HostFixture> {
  const root = await makeRoot(prefix)
  const home = join(root, 'home')
  const cwd = join(root, 'cwd')
  const dist = join(root, 'dist')
  await mkdir(home, { recursive: true })
  await mkdir(cwd, { recursive: true })
  await mkdir(dist, { recursive: true })
  await writeFile(
    join(dist, 'index.html'),
    `<!doctype html><html><body><div id="root">${HARNESS_DIST_MARKER}</div></body></html>`,
  )

  const child = spawn(process.execPath, ['--import', 'tsx', webBin, '--port', '0', '--home', home, '--cwd', cwd], {
    cwd: repoRoot,
    env: childEnv({ HARNESS_DIST: dist }),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  let stdout = ''
  let stderr = ''
  child.stdout?.setEncoding('utf8')
  child.stderr?.setEncoding('utf8')
  child.stdout?.on('data', (chunk: string) => {
    stdout += chunk
  })
  child.stderr?.on('data', (chunk: string) => {
    stderr += chunk
  })

  const base = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`web host did not print its URL in time\nstdout:\n${stdout}\nstderr:\n${stderr}`))
    }, 90_000)
    const poll = () => {
      const match = /http:\/\/127\.0\.0\.1:\d+/.exec(stdout)
      if (match) {
        clearTimeout(timer)
        child.stdout?.off('data', poll)
        resolve(match[0])
      }
    }
    child.stdout?.on('data', poll)
    child.once('exit', (code) => {
      clearTimeout(timer)
      reject(new Error(`web host exited with ${code}\nstdout:\n${stdout}\nstderr:\n${stderr}`))
    })
    poll()
  })

  let healthy = false
  for (let attempt = 0; attempt < 100 && !healthy; attempt += 1) {
    try {
      const response = await fetch(base + '/api/health')
      healthy = response.ok
    } catch {
      await delay(100)
    }
  }
  if (!healthy) {
    child.kill()
    throw new Error(`web host did not answer /api/health\nstdout:\n${stdout}\nstderr:\n${stderr}`)
  }

  return {
    root,
    home,
    cwd,
    dist,
    base,
    child,
    output: () => `${stdout}\n${stderr}`,
    async dispose() {
      if (child.exitCode === null) {
        child.kill()
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            child.kill('SIGKILL')
            resolve()
          }, 5_000)
          child.once('exit', () => {
            clearTimeout(timer)
            resolve()
          })
        })
      }
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    },
  }
}

interface ApiResult {
  status: number
  body: any
  text: string
}

async function api(base: string, path: string, init?: RequestInit): Promise<ApiResult> {
  const response = await fetch(base + path, init)
  const text = await response.text()
  let body: any = text
  try {
    body = text.length > 0 ? JSON.parse(text) : undefined
  } catch {
    body = text
  }
  return { status: response.status, body, text }
}

function postJson(base: string, path: string, payload: unknown): Promise<ApiResult> {
  return api(base, path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
}

function deleteJson(base: string, path: string): Promise<ApiResult> {
  return api(base, path, { method: 'DELETE' })
}

const goodModeContent = (id: string): string =>
  `---\nid: ${id}\ndescription: Review loop\ncapabilities:\n  model:\n    required: true\n  tools:\n    required: false\norganization: tool-loop\n---\nReview the diff and report findings.\n`

interface CliResult {
  code: number | null
  stdout: string
  stderr: string
  combined: string
}

function runCli(args: string[], env: NodeJS.ProcessEnv = childEnv()): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', cliBin, ...args], {
      cwd: repoRoot,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let stdout = ''
    let stderr = ''
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk
    })
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk
    })
    child.once('error', reject)
    child.once('close', (code) => {
      resolve({ code, stdout, stderr, combined: `${stdout}\n${stderr}` })
    })
  })
}

test('GET /api/modes lists built-ins and GET /api/modes/:id exposes the mode contract without implementations', async () => {
  const host = await startWebHost('modes-api-list-')
  try {
    // 夹具生效：宿主服务的是 HARNESS_DIST 指向的 index.html。
    const page = await api(host.base, '/')
    assert.equal(page.status, 200)
    assert.match(page.text, new RegExp(HARNESS_DIST_MARKER))

    const list = await api(host.base, '/api/modes')
    assert.equal(list.status, 200)
    assert.ok(Array.isArray(list.body.modes))
    const rows = list.body.modes as any[]
    const byId = new Map(rows.map((row) => [row.id, row]))
    for (const id of ['chat', 'react', 'plan-execute']) {
      const row = byId.get(id)
      assert.ok(row, `built-in ${id} must be listed`)
      assert.equal(row.builtin, true)
      assert.equal(typeof row.routable, 'boolean', `built-in ${id} must report routable`)
      assert.deepEqual(Object.keys(row).sort(), ['builtin', 'description', 'id', 'routable'])
    }

    const chat = await api(host.base, '/api/modes/chat')
    assert.equal(chat.status, 200)
    assert.equal(chat.body.builtin, true)
    assert.equal(chat.body.mode.id, 'chat')
    assert.deepEqual(chat.body.mode.organization, { kind: 'single' })
    assert.equal(chat.body.mode.capabilities.model.required, true)
    assert.equal('tools' in chat.body.mode.capabilities, false)
    for (const forbidden of ['model', 'tools', 'provider', 'skeleton', 'nodes', 'topology']) {
      assert.equal(forbidden in chat.body.mode, false, `mode detail must not carry "${forbidden}"`)
    }
    assert.match(chat.body.content, /^---\nid: chat\n/)
    assert.match(chat.body.mode.prompt, /chat assistant/)

    const plan = await api(host.base, '/api/modes/plan-execute')
    assert.equal(plan.status, 200)
    assert.equal(plan.body.mode.organization.kind, 'sequence')
    assert.deepEqual(
      plan.body.mode.organization.phases.map((phase: any) => [phase.id, phase.organization.kind]),
      [
        ['plan', 'single'],
        ['execute', 'tool-loop'],
      ],
    )
    assert.equal(plan.body.mode.policies, undefined, 'planning is a session policy, not a builtin mode default')

    const missing = await api(host.base, '/api/modes/no-such-mode')
    assert.equal(missing.status, 404)
    assert.match(missing.body.error, /mode "no-such-mode" not found/)
  } finally {
    await host.dispose()
  }
})

test('POST /api/modes/validate accepts a valid file and rejects legacy fields, id mismatch and bad organizations', async () => {
  const host = await startWebHost('modes-api-validate-')
  try {
    const good = await postJson(host.base, '/api/modes/validate', {
      id: 'review',
      content: goodModeContent('review'),
    })
    assert.equal(good.status, 200)
    assert.equal(good.body.ok, true)
    assert.equal(good.body.mode.id, 'review')
    assert.equal(good.body.mode.organization.kind, 'tool-loop')

    const legacy = await postJson(host.base, '/api/modes/validate', {
      id: 'review',
      content: '---\nid: review\nmodel: deepseek-chat\n---\nbody\n',
    })
    assert.equal(legacy.status, 400)
    assert.equal(legacy.body.ok, false)
    assert.match(legacy.body.error, /unknown field "model"/)

    const skeleton = await postJson(host.base, '/api/modes/validate', {
      id: 'review',
      content: '---\nid: review\nskeleton: { nodes: [] }\n---\nbody\n',
    })
    assert.equal(skeleton.status, 400)
    assert.match(skeleton.body.error, /unknown field "skeleton"/)

    const mismatch = await postJson(host.base, '/api/modes/validate', {
      id: 'other',
      content: goodModeContent('review'),
    })
    assert.equal(mismatch.status, 400)
    assert.match(mismatch.body.error, /must match the requested id "other"/)

    const unknownCapability = await postJson(host.base, '/api/modes/validate', {
      id: 'review',
      content: '---\nid: review\ncapabilities:\n  teleport:\n    required: true\norganization: single\n---\nbody\n',
    })
    assert.equal(unknownCapability.status, 400)
    assert.match(unknownCapability.body.error, /unknown capability "teleport"/)

    const emptySequence = await postJson(host.base, '/api/modes/validate', {
      id: 'review',
      content:
        '---\nid: review\ncapabilities:\n  model:\n    required: true\norganization:\n  kind: sequence\n  phases: []\n---\nbody\n',
    })
    assert.equal(emptySequence.status, 400)
    assert.match(emptySequence.body.error, /at least one phase/)

    // validate 不写文件。
    assert.equal(await exists(join(host.home, 'modes', 'review.md')), false)
  } finally {
    await host.dispose()
  }
})

test('POST/DELETE /api/modes persist and remove mode files on disk', async () => {
  const host = await startWebHost('modes-api-save-')
  try {
    const invalid = await postJson(host.base, '/api/modes', {
      id: 'review',
      content: '---\nid: review\nskeleton: {}\n---\nbody\n',
    })
    assert.equal(invalid.status, 400)
    assert.equal(await exists(join(host.home, 'modes', 'review.md')), false, 'rejected create leaves no file')

    const created = await postJson(host.base, '/api/modes', { id: 'review', content: goodModeContent('review') })
    assert.equal(created.status, 200)
    assert.equal(created.body.mode.id, 'review')
    assert.equal(created.body.mode.organization.kind, 'tool-loop')

    const file = join(host.home, 'modes', 'review.md')
    assert.equal(await exists(file), true, 'create writes <home>/modes/review.md')
    const fileText = await readFile(file, 'utf8')
    assert.match(fileText, /^---\nid: review\n/)

    const detail = await api(host.base, '/api/modes/review')
    assert.equal(detail.status, 200)
    assert.equal(detail.body.builtin, false)
    assert.equal(detail.body.mode.id, 'review')
    assert.equal(detail.body.content, fileText, 'detail content is the file on disk')

    const list = await api(host.base, '/api/modes')
    const review = (list.body.modes as any[]).find((row) => row.id === 'review')
    assert.ok(review)
    assert.equal(review.builtin, false)

    const deleted = await deleteJson(host.base, '/api/modes/review')
    assert.equal(deleted.status, 200)
    assert.equal(deleted.body.deleted, true)
    assert.equal(await exists(file), false, 'delete removes the mode file')
    const afterDelete = await api(host.base, '/api/modes/review')
    assert.equal(afterDelete.status, 404)

    // 没有同名文件的内置模式只报 deleted:false，仍然可读。
    const builtinDelete = await deleteJson(host.base, '/api/modes/chat')
    assert.equal(builtinDelete.status, 200)
    assert.equal(builtinDelete.body.deleted, false)
    const chat = await api(host.base, '/api/modes/chat')
    assert.equal(chat.status, 200)
    assert.equal(chat.body.builtin, true)
  } finally {
    await host.dispose()
  }
})

test('POST /api/session creates a chat session, reports its mode, and refuses to switch an open session', async () => {
  const host = await startWebHost('modes-api-session-')
  try {
    const created = await postJson(host.base, '/api/session', { mode: 'chat' })
    assert.equal(created.status, 200)
    const sessionId = created.body.sessionId
    assert.equal(typeof sessionId, 'string')
    assert.ok(sessionId.length > 0)

    const current = await api(host.base, '/api/session')
    assert.equal(current.status, 200)
    assert.equal(current.body.sessionId, sessionId)
    assert.equal(current.body.mode, 'chat')

    const sessions = await api(host.base, '/api/sessions')
    assert.equal(sessions.status, 200)
    const row = (sessions.body.sessions as any[]).find((entry) => entry.id === sessionId)
    assert.ok(row, 'created session must appear in GET /api/sessions')
    assert.equal(row.mode, 'chat')

    const switched = await postJson(host.base, '/api/session', { sessionId, mode: 'react' })
    assert.equal(switched.status, 400)
    assert.match(switched.body.error, /already open with mode "chat"/)

    const sameMode = await postJson(host.base, '/api/session', { sessionId, mode: 'chat' })
    assert.equal(sameMode.status, 200)
    assert.equal(sameMode.body.sessionId, sessionId)

    const unknown = await postJson(host.base, '/api/session', { mode: 'no-such-mode' })
    assert.equal(unknown.status, 400)
    assert.match(unknown.body.error, /unknown agent mode "no-such-mode"/)

    const stillChat = await api(host.base, '/api/session')
    assert.equal(stillChat.body.mode, 'chat', 'failed switches must not change the open session mode')
  } finally {
    await host.dispose()
  }
})

test('CLI modes list/show/validate and --mode work against a temp home', async () => {
  const home = await makeRoot('modes-cli-')
  try {
    const list = await runCli(['modes', 'list', '--home', home])
    assert.equal(list.code, 0, list.combined)
    assert.match(list.stdout, /chat \(builtin\)\s+single/)
    assert.match(list.stdout, /react \(builtin\)\s+tool-loop/)
    assert.match(list.stdout, /plan-execute \(builtin\)\s+sequence/)

    const json = await runCli(['modes', 'list', '--json', '--home', home])
    assert.equal(json.code, 0, json.combined)
    const parsed = JSON.parse(json.stdout)
    const ids = (parsed.modes as any[]).map((mode) => mode.id)
    assert.deepEqual([...ids].sort(), ['chat', 'plan-execute', 'react'])
    assert.equal((parsed.modes as any[]).find((mode) => mode.id === 'chat').builtin, true)

    const show = await runCli(['modes', 'show', 'chat', '--home', home])
    assert.equal(show.code, 0, show.combined)
    assert.match(show.stdout, /id: chat/)
    assert.match(show.stdout, /organization: single/)

    const valid = await runCli(['modes', 'validate', 'chat', '--home', home])
    assert.equal(valid.code, 0, valid.combined)
    assert.match(valid.stdout, /valid: chat/)

    const badFile = join(home, 'bad.md')
    await writeFile(badFile, '---\nid: bad\nskeleton: {}\n---\nbody\n')
    const invalid = await runCli(['modes', 'validate', 'bad', '--file', badFile, '--home', home])
    assert.equal(invalid.code, 1)
    assert.match(invalid.combined, /invalid:/)
    assert.match(invalid.combined, /unknown field "skeleton"/)

    // --mode 选择会被入口解析：未知 id 在启动期失败。
    const unknownMode = await runCli(['run', 'hi', '--mode', 'no-such-mode', '--home', home])
    assert.equal(unknownMode.code, 1)
    assert.match(unknownMode.combined, /unknown agent mode "no-such-mode"/)

    // --mode chat 写入新会话头；没有 key 时模型调用失败，但模式已落到 session 文件。
    const chatRun = await runCli(['run', 'hi', '--mode', 'chat', '--home', home])
    assert.equal(chatRun.code, 1)
    assert.match(chatRun.combined, /api key is missing/)

    const sessionFiles = (await readdir(join(home, 'sessions'))).filter((name) => name.endsWith('.jsonl'))
    assert.ok(sessionFiles.length >= 1, 'run must create a session file before calling the model')
    let chatSession: string | undefined
    for (const name of sessionFiles) {
      const file = join(home, 'sessions', name)
      const firstLine = (await readFile(file, 'utf8')).split('\n')[0]
      if (firstLine.includes('"mode":"chat"')) {
        chatSession = file
        break
      }
    }
    assert.ok(chatSession, 'the session header records mode chat')
    const header = JSON.parse((await readFile(chatSession, 'utf8')).split('\n')[0])
    assert.equal(header.session.mode, 'chat')

    const sessions = await runCli(['sessions', '--home', home])
    assert.equal(sessions.code, 0, sessions.combined)
    assert.match(sessions.stdout, /\[chat\]/)
    assert.match(sessions.stdout, /\bhi\b/)
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})
