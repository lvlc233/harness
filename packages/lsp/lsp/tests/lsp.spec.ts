/**
 * LSP 的契约测试：配置解析、hover、definition、diagnostics 与路径逃逸。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from 'cordis'
import ToolRegistry from '@new-harness/tools'
import { loadLspConfig, mountLspTools } from '../src/index.ts'

const FIXTURE = fileURLToPath(new URL('./fixtures/fake-lsp.mjs', import.meta.url))

/**
 * 建一个带 lsp.json 的 home 与工作目录。
 * @returns home、cwd 与可执行器。
 */
async function boot() {
  const home = await mkdtemp(join(tmpdir(), 'harness-lsp-home-'))
  const cwd = await mkdtemp(join(tmpdir(), 'harness-lsp-cwd-'))
  await mkdir(home, { recursive: true })
  await writeFile(join(home, 'lsp.json'), JSON.stringify([
    { name: 'fake', command: process.execPath, args: [FIXTURE], extensions: ['.ts'] },
  ]), 'utf8')
  await writeFile(join(cwd, 'a.ts'), 'const x = 1\n', 'utf8')
  const ctx = new Context()
  await ctx.use(ToolRegistry)
  const dispose = await mountLspTools(ctx, { home, cwd })
  const run = async (name: string, input: unknown) => {
    const execution = await ctx.tools.execute([
      { callId: 'c1', name, arguments: JSON.stringify(input) },
    ])
    return execution.results[0]!
  }
  return { ctx, dispose, run }
}

test('1) 配置解析', async () => {
  const home = await mkdtemp(join(tmpdir(), 'harness-lsp-home-'))
  await writeFile(join(home, 'lsp.json'), JSON.stringify({ servers: [{ name: 'x', command: 'node' }] }), 'utf8')
  const configs = await loadLspConfig(home)
  assert.equal(configs[0]?.name, 'x')
})

test('2) hover 与 definition', async () => {
  const { ctx, dispose, run } = await boot()
  const hover = await run('lsp_hover', { path: 'a.ts', line: 1, character: 1 })
  assert.equal(hover.isError, false)
  assert.equal(hover.content, 'HOVER')
  const definition = await run('lsp_definition', { path: 'a.ts', line: 1, character: 1 })
  assert.match(definition.content, /a\.ts:3:4/)
  dispose()
  await ctx.fiber.dispose()
})

test('3) diagnostics 与路径逃逸', async () => {
  const { ctx, dispose, run } = await boot()
  const diagnostics = await run('lsp_diagnostics', { path: 'a.ts' })
  assert.equal(diagnostics.isError, false)
  assert.match(diagnostics.content, /fake warning/)
  const escaped = await run('lsp_hover', { path: '../x.ts', line: 1, character: 1 })
  assert.equal(escaped.isError, true)
  assert.match(escaped.content, /escapes the working directory/)
  dispose()
  await ctx.fiber.dispose()
})
