import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHarness } from '@new-harness/base'
import type { Harness } from '@new-harness/base'
import type { ChatRequest, ProviderFactory, StreamEvent } from '@new-harness/llm'
import type { CallId } from '@new-harness/record'

const SHARED_TOOLS = ['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource']

const FAKE_SERVER = String.raw`
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const logPath = process.argv[2]
const log = (method) => {
  if (logPath) appendFileSync(logPath, method + '\n')
}
const reply = (id, result) => {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n')
}
const replyError = (id, code, message) => {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n')
}

const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  const text = line.trim()
  if (!text) return
  let message
  try {
    message = JSON.parse(text)
  } catch {
    return
  }
  const { id, method, params } = message
  if (id === undefined) return
  log(method)

  if (method === 'initialize') {
    reply(id, {
      protocolVersion: params?.protocolVersion ?? '2024-11-05',
      capabilities: { tools: {}, resources: {} },
      serverInfo: { name: 'fake', version: '1.0.0' },
    })
    return
  }
  if (method === 'tools/list') {
    reply(id, { tools: [] })
    return
  }
  if (method === 'resources/list') {
    if (params?.cursor === 'page2') {
      reply(id, { resources: [{ uri: 'mem://two', name: 'two', mimeType: 'text/plain' }] })
    } else if (params?.cursor) {
      reply(id, { resources: [] })
    } else {
      reply(id, {
        resources: [{ uri: 'mem://one', name: 'one', mimeType: 'text/plain' }],
        nextCursor: 'page2',
      })
    }
    return
  }
  if (method === 'resources/templates/list') {
    reply(id, {
      resourceTemplates: [
        { uriTemplate: 'mem://{name}', name: 'mem', mimeType: 'text/plain', description: 'memory note' },
      ],
    })
    return
  }
  if (method === 'resources/read') {
    reply(id, {
      contents: [
        { uri: 'mem://note', mimeType: 'text/markdown', text: 'hello resource' },
        { uri: 'mem://binary', mimeType: 'application/octet-stream', blob: 'QUJDREVGRw==' },
      ],
    })
    return
  }
  replyError(id, -32601, 'method not found: ' + method)
})
`

interface Fixture {
  root: string
  home: string
  cwd: string
  logPath: string
}

async function makeFixture(withMcp: boolean): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), withMcp ? 'dsh-mcp-resources-' : 'dsh-mcp-empty-'))
  const home = join(root, 'home')
  const cwd = join(root, 'cwd')
  await mkdir(home, { recursive: true })
  await mkdir(cwd, { recursive: true })
  const logPath = join(root, 'server-requests.log')
  if (withMcp) {
    const scriptPath = join(home, 'fake-server.mjs')
    await writeFile(scriptPath, FAKE_SERVER)
    await writeFile(join(home, 'mcp.json'), JSON.stringify({
      servers: [{ name: 'fake', command: process.execPath, args: [scriptPath, logPath] }],
    }, null, 2))
  }
  return { root, home, cwd, logPath }
}

function provider(requests: ChatRequest[]): ProviderFactory {
  return () => ({
    async *stream(request: ChatRequest): AsyncGenerator<StreamEvent> {
      requests.push(request)
      yield { type: 'text-delta', text: 'hello' }
      yield { type: 'done', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1 } }
    },
  })
}

async function startHarness(fixture: Fixture, requests: ChatRequest[]): Promise<Harness> {
  return await createHarness({
    cwd: fixture.cwd,
    home: fixture.home,
    llmFactory: provider(requests),
    mcp: true,
    lsp: false,
    plugins: false,
    subagents: false,
    team: false,
    schedule: false,
    feedback: false,
    goal: false,
    memory: false,
    sessionTools: false,
    skills: false,
    environment: false,
  })
}

async function callTool(harness: Harness, name: string, args: Record<string, unknown>) {
  const execution = await harness.ctx.tools.execute([{
    callId: `call-${name}`,
    name,
    arguments: JSON.stringify(args),
  }])
  return execution.results[0]
}

function parseServerJson(content: string): unknown {
  assert.ok(content.startsWith('MCP server: fake'), `unexpected resource result: ${content}`)
  return JSON.parse(content.slice('MCP server: fake'.length).trim())
}

function contentsOf(parsed: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(parsed)) return parsed as Array<Record<string, unknown>>
  const value = (parsed as { contents?: unknown }).contents
  assert.ok(Array.isArray(value), 'read result should carry a contents array')
  return value as Array<Record<string, unknown>>
}

async function systemPromptOf(harness: Harness, requests: ChatRequest[]): Promise<string> {
  await harness.agent.send({ content: 'say hello' })
  await harness.agent.whenIdle()
  assert.equal(requests.length, 1)
  const system = requests[0].messages.find((message) => message.role === 'system')
  assert.ok(system, 'the request should carry a system message')
  return typeof system!.content === 'string' ? system!.content : JSON.stringify(system!.content)
}

test('mcp resources: configured server exposes the shared tools and the prompt section', async () => {
  const fixture = await makeFixture(true)
  const requests: ChatRequest[] = []
  let harness: Harness | undefined
  try {
    harness = await startHarness(fixture, requests)
    const names = harness.ctx.tools.schemas().map((schema) => schema.name)
    for (const name of SHARED_TOOLS) assert.ok(names.includes(name), `tool surface should include ${name}`)

    const system = await systemPromptOf(harness, requests)
    assert.ok(system.includes('MCP resource servers:'), `system prompt should carry the MCP section:\n${system}`)
    assert.ok(system.includes('fake'), 'the MCP section should list the configured server name')
  } finally {
    if (harness) await harness.dispose()
    await rm(fixture.root, { recursive: true, force: true })
  }
})

test('mcp resources: a home without mcp.json has no resource tools and no prompt section', async () => {
  const fixture = await makeFixture(false)
  const requests: ChatRequest[] = []
  let harness: Harness | undefined
  try {
    harness = await startHarness(fixture, requests)
    const names = harness.ctx.tools.schemas().map((schema) => schema.name)
    for (const name of SHARED_TOOLS) assert.ok(!names.includes(name), `${name} must not exist without mcp.json`)

    const system = await systemPromptOf(harness, requests)
    assert.ok(!system.includes('MCP resource servers:'), 'no MCP prompt section without configured servers')
  } finally {
    if (harness) await harness.dispose()
    await rm(fixture.root, { recursive: true, force: true })
  }
})

test('mcp resources: pagination aggregates without cursor and returns one page with cursor', async () => {
  const fixture = await makeFixture(true)
  const requests: ChatRequest[] = []
  let harness: Harness | undefined
  try {
    harness = await startHarness(fixture, requests)

    const aggregated = await callTool(harness, 'list_mcp_resources', { server: 'fake' })
    assert.equal(aggregated.isError, false)
    const all = parseServerJson(aggregated.content as string) as { resources?: Array<{ uri?: string }> }
    assert.ok(Array.isArray(all.resources), 'list result should carry resources')
    assert.deepEqual(all.resources!.map((resource) => resource.uri), ['mem://one', 'mem://two'])

    const onePage = await callTool(harness, 'list_mcp_resources', { server: 'fake', cursor: 'page2' })
    assert.equal(onePage.isError, false)
    const page = parseServerJson(onePage.content as string) as { resources?: Array<{ uri?: string }> }
    assert.deepEqual(page.resources!.map((resource) => resource.uri), ['mem://two'])

    const log = await readFile(fixture.logPath, 'utf8')
    assert.equal(log.split('\n').filter((line) => line === 'resources/list').length, 3)
  } finally {
    if (harness) await harness.dispose()
    await rm(fixture.root, { recursive: true, force: true })
  }
})

test('mcp resources: templates are listed through the shared tool', async () => {
  const fixture = await makeFixture(true)
  const requests: ChatRequest[] = []
  let harness: Harness | undefined
  try {
    harness = await startHarness(fixture, requests)
    const result = await callTool(harness, 'list_mcp_resource_templates', { server: 'fake' })
    assert.equal(result.isError, false)
    const parsed = parseServerJson(result.content as string) as { resourceTemplates?: Array<Record<string, unknown>> }
    assert.equal(parsed.resourceTemplates?.length, 1)
    assert.equal(parsed.resourceTemplates![0].uriTemplate, 'mem://{name}')
    assert.equal(parsed.resourceTemplates![0].mimeType, 'text/plain')
  } finally {
    if (harness) await harness.dispose()
    await rm(fixture.root, { recursive: true, force: true })
  }
})

test('mcp resources: read keeps uri/mime/text and replaces a base64 blob with its size note', async () => {
  const fixture = await makeFixture(true)
  const requests: ChatRequest[] = []
  let harness: Harness | undefined
  try {
    harness = await startHarness(fixture, requests)
    const result = await callTool(harness, 'read_mcp_resource', { server: 'fake', uri: 'mem://note' })
    assert.equal(result.isError, false)
    const content = result.content as string
    assert.ok(content.startsWith('MCP server: fake'))

    const contents = contentsOf(parseServerJson(content))
    const textEntry = contents.find((entry) => entry.uri === 'mem://note')
    assert.ok(textEntry, 'text resource should stay in the result')
    assert.equal(textEntry!.mimeType, 'text/markdown')
    assert.equal(textEntry!.text, 'hello resource')

    const binaryEntry = contents.find((entry) => entry.mimeType === 'application/octet-stream')
    assert.ok(binaryEntry, 'binary resource should stay in the result')
    assert.equal(binaryEntry!.blob, '[binary resource: 12 base64 characters, not inlined]')
    assert.ok(!content.includes('QUJDREVGRw=='), 'base64 bytes must not be inlined in the tool result')
  } finally {
    if (harness) await harness.dispose()
    await rm(fixture.root, { recursive: true, force: true })
  }
})

test('mcp resources: a scripted model tool call reaches the resource server and its result is recorded', async () => {
  const fixture = await makeFixture(true)
  let harness: Harness | undefined
  try {
    let call = 0
    const llmFactory: ProviderFactory = () => ({
      async *stream(): AsyncGenerator<StreamEvent> {
        call += 1
        if (call === 1) {
          yield {
            type: 'tool-call',
            callId: 'call-read-resource' as CallId,
            name: 'read_mcp_resource',
            arguments: JSON.stringify({ server: 'fake', uri: 'mem://note' }),
          }
          yield { type: 'done', finishReason: 'tool-calls', usage: { inputTokens: 2, outputTokens: 3 } }
          return
        }
        yield { type: 'text-delta', text: 'resource read' }
        yield { type: 'done', finishReason: 'stop', usage: { inputTokens: 2, outputTokens: 1 } }
      },
    })
    harness = await createHarness({
      cwd: fixture.cwd,
      home: fixture.home,
      llmFactory,
      lsp: false,
      plugins: false,
      subagents: false,
      team: false,
      schedule: false,
      feedback: false,
      goal: false,
      memory: false,
      sessionTools: false,
      skills: false,
      environment: false,
    })
    await harness.agent.send({ content: 'read the resource' })
    await harness.agent.whenIdle()

    const results = harness.record.events().filter((event) => event.type === 'tool/result')
    assert.equal(results.length, 1)
    const content = (results[0].data as { content: string }).content
    assert.ok(content.startsWith('MCP server: fake'))
    assert.ok(content.includes('mem://note'))
    assert.ok(content.includes('text/markdown'))
    assert.ok(content.includes('hello resource'))
    assert.ok(content.includes('[binary resource: 12 base64 characters, not inlined]'))
    assert.ok(!content.includes('QUJDREVGRw=='))
  } finally {
    if (harness) await harness.dispose()
    await rm(fixture.root, { recursive: true, force: true })
  }
})

test('mcp resources: an unknown server fails before any resource request is dispatched', async () => {
  const fixture = await makeFixture(true)
  const requests: ChatRequest[] = []
  let harness: Harness | undefined
  try {
    harness = await startHarness(fixture, requests)
    const result = await callTool(harness, 'read_mcp_resource', { server: 'ghost', uri: 'mem://note' })
    assert.equal(result.isError, true)
    const content = result.content as string
    assert.match(content, /ghost/)
    assert.match(content, /unknown/i)

    let log = ''
    try {
      log = await readFile(fixture.logPath, 'utf8')
    } catch {
      log = ''
    }
    assert.ok(!log.split('\n').includes('resources/read'), 'unknown server must not reach the MCP server')
  } finally {
    if (harness) await harness.dispose()
    await rm(fixture.root, { recursive: true, force: true })
  }
})
