/**
 * `providers` 子命令展示 provider 级失败策略：文本模式一行 `policy:`，`--json`
 * 的 provider 条目带 `policy`。
 *
 * 与 `plan-acceptance.spec.ts` 一样跑真实入口（`apps/cli/src/bin.ts` + 仓库自带
 * tsx），不联网：`providers` 不刷新目录，配置 provider 不需要 API key。
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..', '..', '..')
const tsxCli = join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs')
const cliEntry = join(repoRoot, 'apps', 'cli', 'src', 'bin.ts')

type CliRun = { code: number; stdout: string; stderr: string }

/**
 * 在临时 home 里起一次 CLI。
 * @param home - harness home；`llm.json` 放在这里。
 * @param cwd - 工具工作目录。
 * @param args - 子命令参数。
 * @returns 退出码与输出。
 */
function runCli(home: string, cwd: string, args: readonly string[]): Promise<CliRun> {
  const env: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' }
  delete env.DEEPSEEK_API_KEY
  delete env.OPENAI_API_KEY
  delete env.ANTHROPIC_API_KEY
  return new Promise<CliRun>((resolveRun, reject) => {
    const child = spawn(process.execPath, [tsxCli, cliEntry, 'providers', '--home', home, ...args], {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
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
  })
}

/**
 * 建一个带 `llm.json` 的临时 home 与 cwd。
 * @returns 根目录、home 与 cwd。
 */
async function makeHome(): Promise<{ root: string; home: string; cwd: string }> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-cli-providers-'))
  const home = join(root, 'home')
  const cwd = join(root, 'cwd')
  await mkdir(home, { recursive: true })
  await mkdir(cwd, { recursive: true })
  await writeFile(join(home, 'llm.json'), JSON.stringify({
    schemaVersion: 1,
    providers: {
      deepseek: {
        policy: {
          retry: { attempts: 2 },
          fallback: [{ provider: 'openai', model: 'gpt-4o' }],
          limits: { concurrency: 2, requestsPerMinute: 60 },
        },
      },
      openai: { policy: { retry: { attempts: 3, baseDelayMs: 100 } } },
    },
  }), 'utf8')
  return { root, home, cwd }
}

test('providers --json 的 provider 条目带 policy，warnings 记录已应用的策略', async () => {
  const dirs = await makeHome()
  try {
    const run = await runCli(dirs.home, dirs.cwd, ['--json'])
    assert.equal(run.code, 0, `CLI exited ${run.code}. stdout:\n${run.stdout}\nstderr:\n${run.stderr}`)
    const report = JSON.parse(run.stdout) as {
      providers: Array<{ id: string; policy?: unknown }>
      warnings: string[]
    }
    const deepseek = report.providers.find((provider) => provider.id === 'deepseek')
    assert.deepEqual(deepseek?.policy, {
      retry: { attempts: 2 },
      fallback: [{ provider: 'openai', model: 'gpt-4o' }],
      limits: { concurrency: 2, requestsPerMinute: 60 },
    })
    const openai = report.providers.find((provider) => provider.id === 'openai')
    assert.deepEqual(openai?.policy, { retry: { attempts: 3, baseDelayMs: 100 } })
    // anthropic 没有配置策略：字段不出现。
    const anthropic = report.providers.find((provider) => provider.id === 'anthropic')
    assert.equal(anthropic?.policy, undefined)
    assert.ok(
      report.warnings.includes('llm.json: providers.deepseek.policy applied (retry=2 fallback=openai/gpt-4o limits=2/60)'),
      `unexpected warnings: ${JSON.stringify(report.warnings)}`,
    )
  } finally {
    await rm(dirs.root, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('providers 文本模式为每个带策略的 provider 打印一行 policy', async () => {
  const dirs = await makeHome()
  try {
    const run = await runCli(dirs.home, dirs.cwd, [])
    assert.equal(run.code, 0, `CLI exited ${run.code}. stdout:\n${run.stdout}\nstderr:\n${run.stderr}`)
    assert.match(
      run.stdout,
      /  policy: retry=2 fallback=openai\/gpt-4o limits=2\/60/,
    )
    assert.match(run.stdout, /  policy: retry=3/)
    // 没有策略的 provider 不打印 policy 行。
    const anthropicStart = run.stdout.indexOf('- anthropic')
    const anthropicBlock = run.stdout.slice(anthropicStart, run.stdout.indexOf('- openai'))
    assert.doesNotMatch(anthropicBlock, /policy:/)
  } finally {
    await rm(dirs.root, { recursive: true, force: true, maxRetries: 3 })
  }
})
