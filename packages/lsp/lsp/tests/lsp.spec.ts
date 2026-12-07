/**
 * LSP 的契约测试：配置解析、hover、definition、diagnostics、completion、references、
 * rename、documentSymbol、workspaceSymbol、能力缺失、didOpen 去重与路径逃逸。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Context } from 'cordis'
import { LocalFsProvider } from '@new-harness/fs-local'
import ToolRegistry from '@new-harness/tools'
import { loadLspConfig, mountLspTools } from '../src/index.ts'

const FIXTURE = fileURLToPath(new URL('./fixtures/fake-lsp.mjs', import.meta.url))

/** 假服务器收到的一条消息。 */
interface LoggedRequest {
  /** LSP 方法名。 */
  readonly method: string
  /** 请求参数。 */
  readonly params: Record<string, unknown>
}

/**
 * 建一个带 lsp.json 的 home 与工作目录；假服务器的能力可覆盖，收到的请求会写日志。
 * @param options - 单文件读取上限、服务器能力覆盖与服务器声明的扩展名（`null` = 兜底所有文件）。
 * @returns home、cwd、可执行器、请求日志与清理函数所需的服务。
 */
async function boot(options: {
  maxFileBytes?: number
  capabilities?: Record<string, unknown>
  serverExtensions?: readonly string[] | null
} = {}) {
  const home = await mkdtemp(join(tmpdir(), 'harness-lsp-home-'))
  const cwd = await mkdtemp(join(tmpdir(), 'harness-lsp-cwd-'))
  await mkdir(home, { recursive: true })
  const logFile = join(home, 'requests.jsonl')
  const args = [FIXTURE, '--log', logFile]
  if (options.capabilities !== undefined) {
    const capsFile = join(home, 'caps.json')
    await writeFile(capsFile, JSON.stringify(options.capabilities), 'utf8')
    args.push('--caps', capsFile)
  }
  // undefined → 默认只处理 .ts；null → 不写 extensions，按配置语义兜底所有文件。
  const extensions = options.serverExtensions === undefined ? ['.ts'] : options.serverExtensions
  await writeFile(join(home, 'lsp.json'), JSON.stringify([{
    name: 'fake',
    command: process.execPath,
    args,
    ...(extensions === null ? {} : { extensions }),
  }]), 'utf8')
  await writeFile(join(cwd, 'a.ts'), 'const x = 1\n', 'utf8')
  const ctx = new Context()
  await ctx.use(ToolRegistry)
  new LocalFsProvider(ctx, { root: cwd })
  const dispose = await mountLspTools(ctx, {
    home,
    cwd,
    ...(options.maxFileBytes === undefined ? {} : { maxFileBytes: options.maxFileBytes }),
  })
  const run = async (name: string, input: unknown) => {
    const execution = await ctx.tools.execute([
      { callId: 'c1', name, arguments: JSON.stringify(input) },
    ])
    return execution.results[0]!
  }
  const log = async (): Promise<LoggedRequest[]> => {
    let text: string
    try {
      text = await readFile(logFile, 'utf8')
    } catch {
      return []
    }
    return text.split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as LoggedRequest)
  }
  return { ctx, dispose, run, home, cwd, log }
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

test('4) 读文件受 provider 的大小上限约束', async () => {
  // 1 字节上限：修复前直接 node:fs 读全文，判据成立不了。
  const { ctx, dispose, run } = await boot({ maxFileBytes: 1 })
  const hover = await run('lsp_hover', { path: 'a.ts', line: 1, character: 1 })
  assert.equal(hover.isError, true)
  assert.match(hover.content, /limit is 1/)
  dispose()
  await ctx.fiber.dispose()
})

test('5) 没有 fs provider 时挂载失败而不是绕过', async () => {
  const home = await mkdtemp(join(tmpdir(), 'harness-lsp-nofs-'))
  await writeFile(join(home, 'lsp.json'), JSON.stringify([
    { name: 'fake', command: process.execPath, args: [FIXTURE], extensions: ['.ts'] },
  ]), 'utf8')
  const cwd = await mkdtemp(join(tmpdir(), 'harness-lsp-nofs-cwd-'))
  const ctx = new Context()
  await ctx.use(ToolRegistry)
  await assert.rejects(
    () => mountLspTools(ctx, { home, cwd }),
    /requires a filesystem provider/,
  )
  await ctx.fiber.dispose()
})

test('6) completion：trigger 字符进 context，部分结果如实标注', async () => {
  const { ctx, dispose, run, log } = await boot()
  try {
    const triggered = await run('lsp_completion', {
      path: 'a.ts',
      line: 1,
      character: 3,
      triggerCharacter: '.',
    })
    assert.equal(triggered.isError, false)
    assert.match(triggered.content, /^alpha \[method\] — fn alpha\(\): void — Alpha docs$/m)
    assert.match(triggered.content, /^beta \[keyword\]$/m)
    assert.match(triggered.content, /\(incomplete: the server may return more items\)/)

    // 没有 trigger：按手动触发（triggerKind 1）发请求。
    const plain = await run('lsp_completion', { path: 'a.ts', line: 1, character: 1 })
    assert.equal(plain.isError, false)
  } finally {
    dispose()
    await ctx.fiber.dispose()
  }

  const requests = (await log()).filter((entry) => entry.method === 'textDocument/completion')
  assert.equal(requests.length, 2)
  assert.match(String((requests[0]?.params.textDocument as { uri?: unknown }).uri), /a\.ts$/)
  assert.deepEqual(requests[0]?.params.position, { line: 0, character: 2 })
  assert.deepEqual(requests[0]?.params.context, { triggerKind: 2, triggerCharacter: '.' })
  assert.deepEqual(requests[1]?.params.context, { triggerKind: 1 })
})

test('7) references：includeDeclaration 默认 true，位置换算成 1-based', async () => {
  const { ctx, dispose, run, log } = await boot()
  try {
    const withoutDeclaration = await run('lsp_references', {
      path: 'a.ts',
      line: 2,
      character: 5,
      includeDeclaration: false,
    })
    assert.equal(withoutDeclaration.isError, false)
    assert.match(withoutDeclaration.content, /^file:\/\/\/.*a\.ts:2:5$/m)
    assert.match(withoutDeclaration.content, /^file:\/\/\/tmp\/other\.ts:1:1$/m)

    const withDeclaration = await run('lsp_references', { path: 'a.ts', line: 1, character: 1 })
    assert.equal(withDeclaration.isError, false)
  } finally {
    dispose()
    await ctx.fiber.dispose()
  }

  const requests = (await log()).filter((entry) => entry.method === 'textDocument/references')
  assert.equal(requests.length, 2)
  assert.deepEqual(requests[0]?.params.position, { line: 1, character: 4 })
  assert.deepEqual(requests[0]?.params.context, { includeDeclaration: false })
  assert.deepEqual(requests[1]?.params.context, { includeDeclaration: true })
})

test('8) rename：返回 WorkspaceEdit（uri/range/newText），不改文件', async () => {
  const { ctx, dispose, run, cwd, log } = await boot()
  try {
    const renamed = await run('lsp_rename', {
      path: 'a.ts',
      line: 1,
      character: 7,
      newName: 'renamed',
    })
    assert.equal(renamed.isError, false)
    assert.match(renamed.content, /^file:\/\/\/.*a\.ts:1:7-1:8 → renamed$/m)
    // 工具只返回编辑，不落盘。
    assert.equal(await readFile(join(cwd, 'a.ts'), 'utf8'), 'const x = 1\n')
  } finally {
    dispose()
    await ctx.fiber.dispose()
  }

  const requests = (await log()).filter((entry) => entry.method === 'textDocument/rename')
  assert.equal(requests.length, 1)
  assert.deepEqual(requests[0]?.params.position, { line: 0, character: 6 })
  assert.equal(requests[0]?.params.newName, 'renamed')
})

test('9) documentSymbol：保留层级与详情，位置 1-based', async () => {
  const { ctx, dispose, run, cwd, log } = await boot()
  const uri = pathToFileURL(join(cwd, 'a.ts')).href
  try {
    const symbols = await run('lsp_document_symbols', { path: 'a.ts' })
    assert.equal(symbols.isError, false)
    assert.deepEqual(symbols.content.split('\n'), [
      `- Outer [class] ${uri}:1:1`,
      `  - inner [method] ${uri}:3:3 — returns void`,
    ])
  } finally {
    dispose()
    await ctx.fiber.dispose()
  }

  const requests = (await log()).filter((entry) => entry.method === 'textDocument/documentSymbol')
  assert.equal(requests.length, 1)
  assert.equal((requests[0]?.params.textDocument as { uri?: unknown }).uri, uri)
})

test('10) workspaceSymbol：query 原样发出，符号带 uri 与 1-based 位置', async () => {
  const { ctx, dispose, run, log } = await boot()
  try {
    const symbols = await run('lsp_workspace_symbols', { query: 'wid' })
    assert.equal(symbols.isError, false)
    assert.deepEqual(symbols.content.split('\n'), ['Widget [class] file:///tmp/widget.ts:5:1'])
  } finally {
    dispose()
    await ctx.fiber.dispose()
  }

  const requests = (await log()).filter((entry) => entry.method === 'workspace/symbol')
  assert.equal(requests.length, 1)
  assert.deepEqual(requests[0]?.params, { query: 'wid' })
})

test('11) 能力缺失：五个新工具都报不可用且不发请求', async () => {
  const { ctx, dispose, run, log } = await boot({
    capabilities: { hoverProvider: true, definitionProvider: true },
  })
  const cases: Array<{ tool: string; input: Record<string, unknown>; method: string }> = [
    { tool: 'lsp_completion', input: { path: 'a.ts', line: 1, character: 1 }, method: 'textDocument/completion' },
    { tool: 'lsp_references', input: { path: 'a.ts', line: 1, character: 1 }, method: 'textDocument/references' },
    { tool: 'lsp_rename', input: { path: 'a.ts', line: 1, character: 1, newName: 'x' }, method: 'textDocument/rename' },
    { tool: 'lsp_document_symbols', input: { path: 'a.ts' }, method: 'textDocument/documentSymbol' },
    { tool: 'lsp_workspace_symbols', input: { query: 'x' }, method: 'workspace/symbol' },
  ]
  try {
    for (const entry of cases) {
      const result = await run(entry.tool, entry.input)
      assert.equal(result.isError, true, `${entry.tool} must fail when the capability is missing`)
      // workspaceSymbol 走「没有服务器声明该能力」的措辞，其余是「该服务器不支持」。
      assert.match(
        result.content,
        entry.tool === 'lsp_workspace_symbols' ? /workspaceSymbolProvider is not declared/ : /does not support/,
      )
      assert.ok(result.content.includes(entry.method), `${entry.tool} error must name ${entry.method}`)
    }
    // 老工具不受能力门影响：服务器声明了 hoverProvider，照常工作。
    const hover = await run('lsp_hover', { path: 'a.ts', line: 1, character: 1 })
    assert.equal(hover.isError, false)
  } finally {
    dispose()
    await ctx.fiber.dispose()
  }

  const methods = (await log()).map((entry) => entry.method)
  for (const entry of cases) {
    // workspace/symbol 尤其不能在能力缺失时盲发。
    assert.equal(methods.includes(entry.method), false, `${entry.method} must not be sent without its capability`)
  }
})

test('12) didOpen：同一个文件跨多个工具只发一次', async () => {
  const { ctx, dispose, run, log } = await boot()
  try {
    await run('lsp_hover', { path: 'a.ts', line: 1, character: 1 })
    await run('lsp_completion', { path: 'a.ts', line: 1, character: 1 })
    await run('lsp_references', { path: 'a.ts', line: 1, character: 1 })
    await run('lsp_rename', { path: 'a.ts', line: 1, character: 1, newName: 'y' })
    await run('lsp_document_symbols', { path: 'a.ts' })
  } finally {
    dispose()
    await ctx.fiber.dispose()
  }

  const opens = (await log()).filter((entry) => entry.method === 'textDocument/didOpen')
  assert.equal(opens.length, 1)
  const document = opens[0]?.params.textDocument as {
    languageId?: unknown
    version?: unknown
    text?: unknown
  }
  assert.equal(document.languageId, 'ts')
  assert.equal(document.version, 1)
  assert.equal(document.text, 'const x = 1\n')
})

test('12b) 文件内容变化后发 didChange，版本递增', async () => {
  const { ctx, dispose, run, log, cwd } = await boot()
  try {
    await run('lsp_hover', { path: 'a.ts', line: 1, character: 1 })
    await writeFile(join(cwd, 'a.ts'), 'const x = 2\n', 'utf8')
    await run('lsp_hover', { path: 'a.ts', line: 1, character: 1 })
  } finally {
    dispose()
    await ctx.fiber.dispose()
  }

  const changes = (await log()).filter((entry) => entry.method === 'textDocument/didChange')
  assert.equal(changes.length, 1)
  const change = changes[0]?.params as {
    textDocument?: { version?: unknown }
    contentChanges?: Array<{ text?: unknown }>
  }
  assert.equal(change.textDocument?.version, 2)
  assert.equal(change.contentChanges?.[0]?.text, 'const x = 2\n')
})

test('13) 新工具的错误路径：路径逃逸与非法参数都不发请求', async () => {
  const { ctx, dispose, run, log } = await boot()
  try {
    const escaped = await run('lsp_references', { path: '../x.ts', line: 1, character: 1 })
    assert.equal(escaped.isError, true)
    assert.match(escaped.content, /escapes the working directory/)

    const badTrigger = await run('lsp_completion', {
      path: 'a.ts',
      line: 1,
      character: 1,
      triggerCharacter: '..',
    })
    assert.equal(badTrigger.isError, true)
    assert.match(badTrigger.content, /single character/)

    const badName = await run('lsp_rename', { path: 'a.ts', line: 1, character: 1, newName: '' })
    assert.equal(badName.isError, true)
    assert.match(badName.content, /"newName" must be a non-empty string/)
  } finally {
    dispose()
    await ctx.fiber.dispose()
  }

  const methods = (await log()).map((entry) => entry.method)
  assert.equal(methods.includes('textDocument/references'), false)
  assert.equal(methods.includes('textDocument/completion'), false)
  assert.equal(methods.includes('textDocument/rename'), false)
})

test('14) 扩展名路由：没服务器负责的扩展名报错，缺 extensions 的服务器兜底', async () => {
  const routed = await boot({ serverExtensions: ['.md'] })
  try {
    const unhandled = await routed.run('lsp_hover', { path: 'a.ts', line: 1, character: 1 })
    assert.equal(unhandled.isError, true)
    assert.match(unhandled.content, /no lsp server handles "\.ts"/)
    assert.match(unhandled.content, /fake: \.md/)
  } finally {
    routed.dispose()
    await routed.ctx.fiber.dispose()
  }
  // 不负责该扩展名的服务器没有收到任何请求。
  assert.equal((await routed.log()).some((entry) => entry.method === 'textDocument/hover'), false)

  const catchAll = await boot({ serverExtensions: null })
  try {
    const hover = await catchAll.run('lsp_hover', { path: 'a.ts', line: 1, character: 1 })
    assert.equal(hover.isError, false)
    assert.equal(hover.content, 'HOVER')
  } finally {
    catchAll.dispose()
    await catchAll.ctx.fiber.dispose()
  }
})
