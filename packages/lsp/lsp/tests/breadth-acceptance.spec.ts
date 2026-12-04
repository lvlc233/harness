import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHarness } from '@new-harness/base'

// 只依据 packages/lsp/lsp/README.md：
// - lsp.json 的 servers 形状、扩展名路由、能力门、wire 形状与结果文本；
// - 五个广度工具是 lsp_completion / lsp_references / lsp_rename /
//   lsp_document_symbols / lsp_workspace_symbols。
// 假 LSP server 是本测试自写的真实 stdio 进程（JSON-RPC + Content-Length），
// 不读仓库里的既有 fixture，只把收到的消息逐行写进日志供断言。

const FAKE_LSP_SERVER = String.raw`
import { appendFileSync, readFileSync } from 'node:fs'

const logPath = process.argv[2]
const rawCaps = JSON.parse(readFileSync(process.argv[3], 'utf8'))
const empty = Boolean(rawCaps.__empty)
delete rawCaps.__empty
const caps = rawCaps
let fileUri = 'file:///unknown.ts'

function log(message) {
  appendFileSync(logPath, JSON.stringify(message) + '\n')
}

function send(message) {
  const body = JSON.stringify(Object.assign({ jsonrpc: '2.0' }, message))
  process.stdout.write('Content-Length: ' + Buffer.byteLength(body) + '\r\n\r\n' + body)
}

function location() {
  return { uri: fileUri, range: { start: { line: 7, character: 3 }, end: { line: 7, character: 8 } } }
}

function symbols() {
  return [
    {
      name: 'Foo',
      kind: 5,
      detail: 'class Foo',
      range: { start: { line: 0, character: 0 }, end: { line: 5, character: 0 } },
      selectionRange: { start: { line: 0, character: 6 }, end: { line: 0, character: 9 } },
      children: [
        {
          name: 'bar',
          kind: 6,
          detail: 'method bar',
          range: { start: { line: 2, character: 2 }, end: { line: 3, character: 3 } },
          selectionRange: { start: { line: 2, character: 6 }, end: { line: 2, character: 9 } },
        },
      ],
    },
  ]
}

function handle(message) {
  if (message.method === 'initialize') {
    send({ id: message.id, result: { capabilities: caps, serverInfo: { name: 'fake-lsp', version: '1.0.0' } } })
    return
  }
  if (message.method === 'initialized') return
  if (message.method === 'shutdown') {
    send({ id: message.id, result: null })
    return
  }
  if (message.method === 'exit') process.exit(0)
  if (message.method === 'textDocument/didOpen') {
    fileUri = message.params.textDocument.uri
    return
  }
  if (message.method === 'textDocument/completion') {
    send({
      id: message.id,
      result: empty
        ? { isIncomplete: false, items: [] }
        : {
            isIncomplete: true,
            items: [
              { label: 'foo', kind: 2, detail: 'function foo', documentation: 'does foo' },
              { label: 'bar', kind: 3 },
            ],
          },
    })
    return
  }
  if (message.method === 'textDocument/references') {
    send({ id: message.id, result: empty ? [] : [location()] })
    return
  }
  if (message.method === 'textDocument/rename') {
    if (empty) {
      send({ id: message.id, result: null })
    } else {
      const changes = {}
      changes[fileUri] = [
        {
          range: { start: { line: 1, character: 0 }, end: { line: 1, character: 4 } },
          newText: 'renamed',
        },
      ]
      send({ id: message.id, result: { changes: changes } })
    }
    return
  }
  if (message.method === 'textDocument/documentSymbol') {
    send({ id: message.id, result: empty ? [] : symbols() })
    return
  }
  if (message.method === 'workspace/symbol') {
    send({ id: message.id, result: empty ? [] : [ { name: 'Widget', kind: 5, location: location() } ] })
    return
  }
  if (message.id !== undefined) {
    send({ id: message.id, error: { code: -32601, message: 'method not found: ' + message.method } })
  }
}

let buffer = Buffer.alloc(0)
function pump() {
  while (true) {
    const separator = buffer.indexOf('\r\n\r\n')
    if (separator < 0) return
    const header = buffer.subarray(0, separator).toString('utf8')
    const lengthMatch = /Content-Length:\s*(\d+)/i.exec(header)
    if (!lengthMatch) {
      buffer = buffer.subarray(separator + 4)
      continue
    }
    const length = Number(lengthMatch[1])
    const start = separator + 4
    if (buffer.length < start + length) return
    const body = buffer.subarray(start, start + length).toString('utf8')
    buffer = buffer.subarray(start + length)
    const message = JSON.parse(body)
    log({ method: message.method, id: message.id, params: message.params })
    handle(message)
  }
}

process.stdin.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk])
  pump()
})
process.stdin.on('end', () => process.exit(0))
process.stdin.resume()
`

type WireMessage = { method?: string; params?: Record<string, unknown> }
type ToolCall = { name: string; params: Record<string, unknown> }
type ToolResult = { content: string; isError: boolean }

function scriptedProvider(calls: ToolCall[]): unknown {
  const steps: Array<{ toolCalls?: Array<{ name: string; arguments: string }>; text?: string }> = []
  for (const call of calls) {
    steps.push({ toolCalls: [{ name: call.name, arguments: JSON.stringify(call.params) }] })
    steps.push({ text: 'ok' })
  }
  let index = 0
  let callSeq = 0
  const factory = () => ({
    async *stream() {
      const step = steps[Math.min(index, steps.length - 1)] ?? { text: 'ok' }
      index += 1
      for (const call of step.toolCalls ?? []) {
        callSeq += 1
        yield {
          type: 'tool-call',
          callId: `lsp-acceptance-${callSeq}`,
          name: call.name,
          arguments: call.arguments,
        }
      }
      if (step.text) yield { type: 'text-delta', text: step.text }
      yield { type: 'done', finishReason: step.toolCalls?.length ? 'tool-calls' : 'stop' }
    },
  })
  return factory
}

type LspCase = {
  root: string
  home: string
  cwd: string
  logPath: string
  lspJson: string
}

async function makeLspCase(prefix: string, caps: Record<string, unknown>): Promise<LspCase> {
  const root = await mkdtemp(join(tmpdir(), prefix))
  const home = join(root, 'home')
  const cwd = join(root, 'cwd')
  await mkdir(home, { recursive: true })
  await mkdir(cwd, { recursive: true })
  const serverPath = join(cwd, 'fake-lsp.mjs')
  const logPath = join(root, 'wire.log')
  const capsPath = join(root, 'caps.json')
  await writeFile(serverPath, FAKE_LSP_SERVER)
  await writeFile(join(cwd, 'file.ts'), 'export const value = 1\n')
  await writeFile(capsPath, JSON.stringify(caps))
  const lspJson = join(home, 'lsp.json')
  await writeFile(
    lspJson,
    JSON.stringify(
      {
        servers: [
          {
            name: 'fake',
            command: process.execPath,
            args: [serverPath, logPath, capsPath],
            extensions: ['.ts'],
          },
        ],
      },
      null,
      2,
    ),
  )
  return { root, home, cwd, logPath, lspJson }
}

type HarnessLike = {
  agent: { send: (input: { content: string }) => unknown; whenIdle: () => Promise<void> }
  record: { events: () => readonly unknown[] }
  dispose: () => Promise<void>
}

async function createScriptedHarness(lspCase: LspCase, calls: ToolCall[]): Promise<HarnessLike> {
  const create = createHarness as unknown as (options: Record<string, unknown>) => Promise<HarnessLike>
  return create({
    cwd: lspCase.cwd,
    home: lspCase.home,
    llmFactory: scriptedProvider(calls),
  })
}

function lastToolResult(harness: HarnessLike): ToolResult {
  const events = harness.record.events() as Array<{ type?: string; data?: { content?: unknown; isError?: unknown } }>
  const results = events.filter((event) => event.type === 'tool/result')
  assert.ok(results.length > 0, 'the turn produced no tool/result event')
  const data = results[results.length - 1]!.data ?? {}
  return { content: String(data.content ?? ''), isError: Boolean(data.isError) }
}

async function runCalls(harness: HarnessLike, calls: ToolCall[]): Promise<ToolResult[]> {
  const results: ToolResult[] = []
  for (let index = 0; index < calls.length; index += 1) {
    harness.agent.send({ content: `call ${index}` })
    await harness.agent.whenIdle()
    results.push(lastToolResult(harness))
  }
  return results
}

async function readWire(lspCase: LspCase): Promise<WireMessage[]> {
  const text = await readFile(lspCase.logPath, 'utf8')
  return text
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as WireMessage)
}

function messagesFor(wire: WireMessage[], method: string): WireMessage[] {
  return wire.filter((message) => message.method === method)
}

test('lsp breadth: completion, references, rename, document symbols and workspace symbols', async () => {
  const lspCase = await makeLspCase('dsh-lsp-breadth-', {
    completionProvider: { triggerCharacters: ['.'] },
    referencesProvider: true,
    renameProvider: true,
    documentSymbolProvider: true,
    workspaceSymbolProvider: true,
  })
  let harness: HarnessLike | undefined
  try {
    const calls: ToolCall[] = [
      { name: 'lsp_completion', params: { path: 'file.ts', line: 3, character: 5, triggerCharacter: '.' } },
      { name: 'lsp_references', params: { path: 'file.ts', line: 8, character: 4, includeDeclaration: false } },
      { name: 'lsp_rename', params: { path: 'file.ts', line: 2, character: 1, newName: 'renamed' } },
      { name: 'lsp_document_symbols', params: { path: 'file.ts' } },
      { name: 'lsp_workspace_symbols', params: { query: 'Widget' } },
      { name: 'lsp_references', params: { path: 'file.ts', line: 8, character: 4 } },
    ]
    harness = await createScriptedHarness(lspCase, calls)
    const fileBefore = await readFile(join(lspCase.cwd, 'file.ts'), 'utf8')
    const results = await runCalls(harness, calls)
    const wire = await readWire(lspCase)

    // 结果文本
    assert.equal(results[0]!.isError, false, 'completion should succeed')
    assert.match(results[0]!.content, /foo \[method\]/, 'completion must render label and a kind name')
    assert.match(results[0]!.content, /function foo/, 'completion must render detail')
    assert.match(results[0]!.content, /does foo/, 'completion must render documentation')
    assert.match(
      results[0]!.content,
      /\(incomplete: the server may return more items\)/,
      'an incomplete CompletionList must be marked explicitly',
    )

    assert.equal(results[1]!.isError, false, 'references should succeed')
    assert.match(results[1]!.content, /file\.ts:8:4/, 'references must render uri:1-based-line:1-based-character')

    assert.equal(results[2]!.isError, false, 'rename should succeed')
    assert.match(results[2]!.content, /file\.ts:2:1-2:5/, 'rename must render the 1-based edit range')
    assert.match(results[2]!.content, /renamed/, 'rename must render newText')
    assert.equal(
      await readFile(join(lspCase.cwd, 'file.ts'), 'utf8'),
      fileBefore,
      'rename must be compute-only and never modify the file',
    )

    assert.equal(results[3]!.isError, false, 'document symbols should succeed')
    const symbolLines = results[3]!.content.split('\n')
    assert.ok(
      symbolLines.some((line) => /^- Foo\b/.test(line)),
      `document symbols must render the root at depth 0, got: ${results[3]!.content}`,
    )
    assert.ok(
      symbolLines.some((line) => /^ {2}- bar\b/.test(line)),
      `document symbols must render children indented by two spaces, got: ${results[3]!.content}`,
    )
    assert.match(results[3]!.content, /class Foo/, 'document symbols must append detail when present')

    assert.equal(results[4]!.isError, false, 'workspace symbols should succeed')
    assert.match(results[4]!.content, /Widget/, 'workspace symbols must render the symbol name')
    assert.match(results[4]!.content, /Widget \[class\] .*file\.ts:8:4/, 'workspace symbols must render the 1-based range')

    assert.equal(results[5]!.isError, false, 'references with default includeDeclaration should succeed')
    assert.match(results[5]!.content, /file\.ts:8:4/)

    // wire 参数
    const completions = messagesFor(wire, 'textDocument/completion')
    assert.equal(completions.length, 1)
    assert.deepEqual(completions[0]!.params?.position, { line: 2, character: 4 }, 'tool positions are 1-based, wire is 0-based')
    const completionContext = completions[0]!.params?.context as { triggerKind?: unknown; triggerCharacter?: unknown }
    assert.equal(completionContext.triggerKind, 2, 'triggerCharacter must send triggerKind 2')
    assert.equal(completionContext.triggerCharacter, '.')

    const references = messagesFor(wire, 'textDocument/references')
    assert.equal(references.length, 2)
    const referenceContexts = references.map(
      (message) => message.params?.context as { includeDeclaration?: unknown },
    )
    assert.equal(referenceContexts[0]!.includeDeclaration, false, 'explicit includeDeclaration=false must reach the wire')
    assert.equal(referenceContexts[1]!.includeDeclaration, true, 'includeDeclaration must default to true')

    const renames = messagesFor(wire, 'textDocument/rename')
    assert.equal(renames.length, 1)
    assert.deepEqual(renames[0]!.params?.position, { line: 1, character: 0 })
    assert.equal(renames[0]!.params?.newName, 'renamed')

    const documentSymbols = messagesFor(wire, 'textDocument/documentSymbol')
    assert.equal(documentSymbols.length, 1)
    const documentSymbolUri = (documentSymbols[0]!.params?.textDocument as { uri?: unknown } | undefined)?.uri
    assert.equal(typeof documentSymbolUri, 'string')
    assert.match(String(documentSymbolUri), /file\.ts$/)

    const workspaceSymbols = messagesFor(wire, 'workspace/symbol')
    assert.equal(workspaceSymbols.length, 1)
    assert.deepEqual(workspaceSymbols[0]!.params, { query: 'Widget' }, 'workspace symbols must send the query verbatim')
  } finally {
    if (harness) await harness.dispose()
    await rm(lspCase.root, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('lsp capability gate: missing capabilities fail without sending the request', async () => {
  const lspCase = await makeLspCase('dsh-lsp-gate-', { completionProvider: {} })
  let harness: HarnessLike | undefined
  try {
    const calls: ToolCall[] = [
      { name: 'lsp_references', params: { path: 'file.ts', line: 1, character: 1 } },
      { name: 'lsp_rename', params: { path: 'file.ts', line: 1, character: 1, newName: 'x' } },
      { name: 'lsp_document_symbols', params: { path: 'file.ts' } },
      { name: 'lsp_workspace_symbols', params: { query: 'Anything' } },
      { name: 'lsp_completion', params: { path: 'file.ts', line: 1, character: 1 } },
    ]
    harness = await createScriptedHarness(lspCase, calls)
    const results = await runCalls(harness, calls)
    const wire = await readWire(lspCase)

    assert.equal(results[0]!.isError, true)
    assert.match(results[0]!.content, /textDocument\/references/)
    assert.match(results[0]!.content, /referencesProvider is not declared/)
    assert.equal(results[1]!.isError, true)
    assert.match(results[1]!.content, /textDocument\/rename/)
    assert.match(results[1]!.content, /renameProvider is not declared/)
    assert.equal(results[2]!.isError, true)
    assert.match(results[2]!.content, /textDocument\/documentSymbol/)
    assert.match(results[2]!.content, /documentSymbolProvider is not declared/)
    assert.equal(results[3]!.isError, true)
    assert.match(results[3]!.content, /workspace\/symbol/)
    assert.match(results[3]!.content, /workspaceSymbolProvider is not declared/)
    assert.equal(results[4]!.isError, false, 'the one declared capability must still work')

    assert.equal(messagesFor(wire, 'textDocument/references').length, 0)
    assert.equal(messagesFor(wire, 'textDocument/rename').length, 0)
    assert.equal(messagesFor(wire, 'textDocument/documentSymbol').length, 0)
    assert.equal(
      messagesFor(wire, 'workspace/symbol').length,
      0,
      'workspace/symbol must not be sent when no server declares workspaceSymbolProvider',
    )
    assert.equal(messagesFor(wire, 'textDocument/completion').length, 1, 'the declared completion capability still sends')
    assert.ok(messagesFor(wire, 'initialize').length > 0, 'the server was initialized, so the gate happened after initialize')
  } finally {
    if (harness) await harness.dispose()
    await rm(lspCase.root, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('lsp empty results: an explicit empty answer renders (no ...) instead of fabricated content', async () => {
  const lspCase = await makeLspCase('dsh-lsp-empty-', {
    completionProvider: {},
    referencesProvider: true,
    documentSymbolProvider: true,
    workspaceSymbolProvider: true,
    __empty: true,
  })
  let harness: HarnessLike | undefined
  try {
    const calls: ToolCall[] = [
      { name: 'lsp_completion', params: { path: 'file.ts', line: 1, character: 1 } },
      { name: 'lsp_references', params: { path: 'file.ts', line: 1, character: 1 } },
      { name: 'lsp_document_symbols', params: { path: 'file.ts' } },
      { name: 'lsp_workspace_symbols', params: { query: 'Nothing' } },
    ]
    harness = await createScriptedHarness(lspCase, calls)
    const results = await runCalls(harness, calls)

    for (const [index, result] of results.entries()) {
      assert.equal(result.isError, false, `empty result ${index} must not be an error: ${result.content}`)
      assert.match(
        result.content.trim(),
        /^\(no [^)]+\)$/,
        `an explicit empty server result must render (no ...), got: ${JSON.stringify(result.content)}`,
      )
    }
  } finally {
    if (harness) await harness.dispose()
    await rm(lspCase.root, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('lsp errors: unknown file and unknown extension are reported without inventing a request', async () => {
  const lspCase = await makeLspCase('dsh-lsp-errors-', {
    completionProvider: {},
    referencesProvider: true,
    documentSymbolProvider: true,
  })
  let harness: HarnessLike | undefined
  try {
    const calls: ToolCall[] = [
      { name: 'lsp_completion', params: { path: 'missing.ts', line: 1, character: 1 } },
      { name: 'lsp_completion', params: { path: 'notes.xyz', line: 1, character: 1 } },
    ]
    harness = await createScriptedHarness(lspCase, calls)
    const results = await runCalls(harness, calls)
    const wire = await readWire(lspCase)

    assert.equal(results[0]!.isError, true, 'a missing file must be a tool error')
    assert.match(
      results[0]!.content,
      /missing\.ts|ENOENT|no such file|not found|does not exist/i,
      `a missing file must be reported as such, got: ${results[0]!.content}`,
    )
    assert.equal(results[1]!.isError, true, 'an unknown extension must be a tool error')
    assert.match(
      results[1]!.content,
      /no lsp server handles "\.xyz"/,
      `an unknown extension must name the routing failure, got: ${results[1]!.content}`,
    )
    assert.equal(
      messagesFor(wire, 'textDocument/completion').length,
      0,
      'neither error path may send a completion request',
    )
  } finally {
    if (harness) await harness.dispose()
    await rm(lspCase.root, { recursive: true, force: true, maxRetries: 3 })
  }
})
