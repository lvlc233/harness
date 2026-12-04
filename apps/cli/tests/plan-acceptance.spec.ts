import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// 只依据 apps/cli/README.md 的公开行为：
// - `/plan` / `/plan off` 只切换模式、不进模型历史，也不需要 API key；
// - `/plan <message>` 先进入计划模式，再把 <message> 作为普通消息提交；
// - 输出标记由任务契约给定：`[plan mode on]` / `[plan mode off]`。
// 具体入口是 `apps/cli/src/bin.ts`，通过仓库自带的 tsx 运行，不读 src。

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..', '..', '..')
const tsxCli = join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs')
const cliEntry = join(repoRoot, 'apps', 'cli', 'src', 'bin.ts')

type CliRun = { code: number; stdout: string; stderr: string }

function runCli(home: string, cwd: string, lines: string[]): Promise<CliRun> {
  const env: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' }
  delete env.DEEPSEEK_API_KEY
  delete env.OPENAI_API_KEY
  delete env.ANTHROPIC_API_KEY

  return new Promise<CliRun>((resolveRun, reject) => {
    const child = spawn(process.execPath, [tsxCli, cliEntry, '--home', home, '--cwd', cwd], {
      cwd: repoRoot,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk
    })
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error(`CLI did not exit within 60s. stdout:\n${stdout}\nstderr:\n${stderr}`))
    }, 60_000)
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolveRun({ code: code ?? -1, stdout, stderr })
    })
    child.stdin.end(`${lines.join('\n')}\n`)
  })
}

async function makeHome(prefix: string): Promise<{ root: string; home: string; cwd: string }> {
  const root = await mkdtemp(join(tmpdir(), prefix))
  const home = join(root, 'home')
  const cwd = join(root, 'cwd')
  await mkdir(home, { recursive: true })
  await mkdir(cwd, { recursive: true })
  return { root, home, cwd }
}

function indexOfOrFail(haystack: string, needle: string): number {
  const index = haystack.indexOf(needle)
  assert.ok(index >= 0, `expected stdout to contain ${JSON.stringify(needle)}, got:\n${haystack}`)
  return index
}

test('/plan and /plan off switch the marker without a model request', async () => {
  const dirs = await makeHome('dsh-cli-plan-')
  try {
    const run = await runCli(dirs.home, dirs.cwd, ['/plan', '/plan off'])
    const output = `${run.stdout}\n${run.stderr}`
    assert.equal(run.code, 0, `CLI exited ${run.code}. stdout:\n${run.stdout}\nstderr:\n${run.stderr}`)
    const on = indexOfOrFail(run.stdout, '[plan mode on]')
    const off = indexOfOrFail(run.stdout, '[plan mode off]')
    assert.ok(on < off, 'plan mode should be turned on before it is turned off')
    assert.doesNotMatch(
      output,
      /MISSING_CREDENTIAL|API key|DEEPSEEK_API_KEY|ECONNREFUSED|fetch failed/i,
      'the two plan commands must not trigger a model request (no credential error may appear)',
    )
    const sessions = await readdir(join(dirs.home, 'sessions')).catch(() => [] as string[])
    const eventTypes: string[] = []
    for (const file of sessions.filter((name) => name.endsWith('.jsonl'))) {
      const lines = (await readFile(join(dirs.home, 'sessions', file), 'utf8')).split('\n').filter(Boolean)
      for (const line of lines) {
        try {
          const event = JSON.parse(line) as { type?: unknown }
          if (typeof event.type === 'string') eventTypes.push(event.type)
        } catch {
          // 头部的 format 行没有 type，不是事件
        }
      }
    }
    assert.ok(
      eventTypes.every((type) => type !== 'user/message' && type !== 'assistant/message'),
      `the two plan commands must not create model history; recorded events: ${JSON.stringify(eventTypes)}`,
    )
  } finally {
    await rm(dirs.root, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('/plan <message> is stripped to the ordinary message instead of being sent verbatim', async () => {
  const dirs = await makeHome('dsh-cli-plan-message-')
  try {
    const run = await runCli(dirs.home, dirs.cwd, ['/plan write a plan'])
    assert.equal(run.code, 0, `CLI exited ${run.code}. stdout:\n${run.stdout}\nstderr:\n${run.stderr}`)
    assert.doesNotMatch(run.stdout, /\[plan mode off\]/)

    const sessionsDir = join(dirs.home, 'sessions')
    const files = (await readdir(sessionsDir).catch(() => [] as string[])).filter((name) => name.endsWith('.jsonl'))
    assert.ok(files.length > 0, `no session was persisted. stdout:\n${run.stdout}\nstderr:\n${run.stderr}`)

    const userMessages: string[] = []
    for (const file of files) {
      const lines = (await readFile(join(sessionsDir, file), 'utf8')).split('\n').filter(Boolean)
      for (const line of lines) {
        let event: { type?: unknown; data?: { content?: unknown } }
        try {
          event = JSON.parse(line) as { type?: unknown; data?: { content?: unknown } }
        } catch {
          continue
        }
        if (event.type === 'user/message' && typeof event.data?.content === 'string') {
          userMessages.push(event.data.content)
        }
      }
    }

    assert.ok(
      userMessages.includes('write a plan'),
      `the remainder of /plan <message> should be recorded as the user message; got ${JSON.stringify(userMessages)}`,
    )
    assert.ok(
      userMessages.every((message) => !message.trimStart().startsWith('/plan')),
      `/plan <message> must not be recorded as an ordinary user message; got ${JSON.stringify(userMessages)}`,
    )
  } finally {
    await rm(dirs.root, { recursive: true, force: true, maxRetries: 3 })
  }
})
