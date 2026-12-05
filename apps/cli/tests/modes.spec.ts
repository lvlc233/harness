/**
 * `modes show` 的 CLI 契约：文本与 --json 都展示模式级能力行覆盖 rows。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..', '..', '..')
const tsxCli = join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs')
const cliEntry = join(repoRoot, 'apps', 'cli', 'src', 'bin.ts')

/**
 * 跑一次 CLI。
 * @param args - 子命令参数。
 * @returns 退出码与输出。
 */
function runCli(args: readonly string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolveRun, reject) => {
    const child = spawn(process.execPath, [tsxCli, cliEntry, ...args], {
      cwd: repoRoot,
      env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => { stdout += chunk })
    child.stderr.on('data', (chunk: string) => { stderr += chunk })
    child.on('error', reject)
    child.on('close', (code) => resolveRun({ code: code ?? -1, stdout, stderr }))
  })
}

test('modes show 文本与 --json 都带 rows', async () => {
  const home = await mkdtemp(join(tmpdir(), 'harness-cli-modes-rows-'))
  await mkdir(join(home, 'presets'), { recursive: true })
  await writeFile(join(home, 'presets', 'files-only.md'), `---
description: files only
rows:
  - id: web
    disabled: true
  - id: browser
    config:
      enabled: false
---
Files only.
`, 'utf8')

  const json = await runCli(['modes', 'show', 'files-only', '--home', home, '--json'])
  assert.equal(json.code, 0, json.stderr)
  const body = JSON.parse(json.stdout) as { rows: unknown }
  assert.deepEqual(body.rows, [
    { id: 'web', disabled: true },
    { id: 'browser', config: { enabled: false } },
  ])

  const text = await runCli(['modes', 'validate', 'files-only', '--home', home])
  assert.equal(text.code, 0, text.stderr)
  assert.match(text.stdout, /rows: 2 override\(s\)/)
  assert.match(text.stdout, /- web {2}disabled/)
  assert.match(text.stdout, /- browser {2}config=\{"enabled":false\}/)
})
