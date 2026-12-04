/**
 * MCP 客户端的契约测试：配置解析、initialize/tools/list、tools/call，以及三个
 * 共享资源工具（list / templates / read）的分页、显式 server、二进制长度说明、
 * 失败服务器与「没有服务器时工具和提示词段都不出现」。
 *
 * 连接是真实 stdio 子进程（`tests/fixtures/fake-server.mjs`），不联网。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from 'cordis'
import ToolRegistry from '@new-harness/tools'
import { McpClient, loadMcpConfig, mountMcpTools } from '../src/index.ts'

const FIXTURE = fileURLToPath(new URL('./fixtures/fake-server.mjs', import.meta.url))

/**
 * 建一个带 mcp.json 的临时 home。
 * @param config - 写入的配置；undefined 表示不写文件。
 * @returns home 目录。
 */
async function homeWith(config: unknown): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), 'harness-mcp-'))
  await mkdir(home, { recursive: true })
  if (config !== undefined) {
    await writeFile(join(home, 'mcp.json'), JSON.stringify(config), 'utf8')
  }
  return home
}

/** 一个 fake 服务器的配置。 */
function fakeServer(): Record<string, unknown> {
  return { name: 'fake', command: process.execPath, args: [FIXTURE] }
}

/** system prompt 注册到的 section 快照。 */
interface SectionSnapshot {
  /** section 名。 */
  readonly name: string
  /** 排序。 */
  readonly order?: number
  /** 文本。 */
  readonly text: string
}

test('1) 配置解析：数组与 servers 对象，非法配置报错', async () => {
  const home = await homeWith({ servers: [fakeServer()] })
  const configs = await loadMcpConfig(home)
  assert.equal(configs[0]?.name, 'fake')

  const bad = await homeWith({ servers: [{ name: 'bad name', command: 'x' }] })
  await assert.rejects(() => loadMcpConfig(bad), /invalid name/)
  const dup = await homeWith([{ name: 'a', command: 'x' }, { name: 'a', command: 'y' }])
  await assert.rejects(() => loadMcpConfig(dup), /duplicate/)
  const missing = await homeWith(undefined)
  assert.deepEqual(await loadMcpConfig(missing), [])
})

test('2) 客户端：tools/call、资源分页、模板分页、文本与二进制内容', async () => {
  const client = new McpClient({ name: 'fake', command: process.execPath, args: [FIXTURE] })
  const tools = await client.start()
  assert.deepEqual(tools.map((tool) => tool.name), ['echo', 'fail'])
  assert.equal((await client.callTool('echo', { text: 'hi' })).content, 'echo:hi')
  assert.equal((await client.callTool('fail', {})).isError, true)

  const first = await client.listResources()
  assert.equal(first.resources[0]?.uri, 'mem://note')
  assert.equal(first.nextCursor, 'page2')
  const second = await client.listResources('page2')
  assert.equal(second.resources[0]?.uri, 'mem://second')
  assert.equal(second.nextCursor, undefined)

  const templates = await client.listResourceTemplates()
  assert.equal(templates.templates[0]?.uriTemplate, 'mem://note/{id}')
  assert.equal(templates.nextCursor, 'page2')
  const moreTemplates = await client.listResourceTemplates('page2')
  assert.equal(moreTemplates.templates[0]?.name, 'blob-template')

  const text = await client.readResource('mem://note')
  assert.deepEqual(text, [{ uri: 'mem://note', mimeType: 'text/plain', text: 'resource text' }])
  const binary = await client.readResource('mem://blob')
  assert.equal(binary[0]?.mimeType, 'application/octet-stream')
  assert.equal(binary[0]?.blob, 'QUJDREVGRw==')
  await assert.rejects(() => client.readResource('mem://missing'), /resource not found/)
  client.close()
})

test('3) 共享资源工具：聚合全部分页、显式 cursor、显式 server、未知 server 报错', async () => {
  const home = await homeWith([fakeServer()])
  const ctx = new Context()
  await ctx.use(ToolRegistry)
  const dispose = await mountMcpTools(ctx, home)
  try {
    const names = ctx.tools.schemas().map((schema) => schema.name)
    assert.ok(names.includes('fake__echo'), names.join(','))
    assert.ok(names.includes('list_mcp_resources'), names.join(','))
    assert.ok(names.includes('list_mcp_resource_templates'), names.join(','))
    assert.ok(names.includes('read_mcp_resource'), names.join(','))
    // 旧的按服务器资源工具已被共享三工具取代。
    assert.equal(names.includes('fake__list_resources'), false)

    const all = await ctx.tools.execute([
      { callId: 'c1', name: 'list_mcp_resources', arguments: JSON.stringify({ server: 'fake' }) },
    ])
    const allContent = all.results[0]?.content ?? ''
    assert.match(allContent, /MCP server: fake/)
    assert.match(allContent, /mem:\/\/note/)
    assert.match(allContent, /mem:\/\/second/)
    assert.equal(/nextCursor/.test(allContent), false, '不带游标时聚合全部分页，不回传游标')

    const page = await ctx.tools.execute([
      { callId: 'c2', name: 'list_mcp_resources', arguments: JSON.stringify({ server: 'fake', cursor: 'page2' }) },
    ])
    const pageContent = page.results[0]?.content ?? ''
    assert.match(pageContent, /mem:\/\/second/)
    assert.equal(/mem:\/\/note/.test(pageContent), false, '带游标时只返回那一页')

    const templates = await ctx.tools.execute([
      { callId: 'c3', name: 'list_mcp_resource_templates', arguments: JSON.stringify({ server: 'fake' }) },
    ])
    assert.match(templates.results[0]?.content ?? '', /mem:\/\/note\/\{id\}/)
    assert.match(templates.results[0]?.content ?? '', /mem:\/\/blob\/\{id\}/)

    const unknown = await ctx.tools.execute([
      { callId: 'c4', name: 'list_mcp_resources', arguments: JSON.stringify({ server: 'ghost' }) },
    ])
    assert.equal(unknown.results[0]?.isError, true)
    assert.match(unknown.results[0]?.content ?? '', /unknown MCP server "ghost"/)

    const missingServer = await ctx.tools.execute([
      { callId: 'c5', name: 'read_mcp_resource', arguments: JSON.stringify({ uri: 'mem://note' }) },
    ])
    assert.equal(missingServer.results[0]?.isError, true)
    assert.match(missingServer.results[0]?.content ?? '', /"server" must be a non-empty string/)
  } finally {
    dispose()
    await ctx.fiber.dispose()
  }
})

test('4) 文本资源保留 URI/MIME，二进制只给长度说明，读取失败如实报错', async () => {
  const home = await homeWith([fakeServer()])
  const ctx = new Context()
  await ctx.use(ToolRegistry)
  const dispose = await mountMcpTools(ctx, home)
  try {
    const text = await ctx.tools.execute([
      { callId: 'c1', name: 'read_mcp_resource', arguments: JSON.stringify({ server: 'fake', uri: 'mem://note' }) },
    ])
    const textContent = text.results[0]?.content ?? ''
    assert.match(textContent, /resource text/)
    assert.match(textContent, /mem:\/\/note/)
    assert.match(textContent, /text\/plain/)

    const binary = await ctx.tools.execute([
      { callId: 'c2', name: 'read_mcp_resource', arguments: JSON.stringify({ server: 'fake', uri: 'mem://blob' }) },
    ])
    const binaryContent = binary.results[0]?.content ?? ''
    assert.match(binaryContent, /application\/octet-stream/)
    assert.match(binaryContent, /\[binary resource: 12 base64 characters, not inlined\]/)
    assert.equal(binaryContent.includes('QUJDREVGRw=='), false, 'base64 不能进入工具结果')
    assert.match(binaryContent, /"blob": "\[binary resource: 12 base64 characters, not inlined\]"/)

    const failed = await ctx.tools.execute([
      { callId: 'c3', name: 'read_mcp_resource', arguments: JSON.stringify({ server: 'fake', uri: 'mem://missing' }) },
    ])
    assert.equal(failed.results[0]?.isError, true)
    assert.match(failed.results[0]?.content ?? '', /resource not found/)
  } finally {
    dispose()
    await ctx.fiber.dispose()
  }
})

test('5) 系统提示词段列出服务器名；没有服务器时既无工具也无提示词段', async () => {
  // 有服务器：注册一个 mcp-resources section，名字来自 mcp.json。
  const home = await homeWith([fakeServer()])
  const ctx = new Context()
  await ctx.use(ToolRegistry)
  const sections: SectionSnapshot[] = []
  ctx.provide('context', {
    registerSection(section: SectionSnapshot): () => void {
      sections.push(section)
      return () => {
        const index = sections.indexOf(section)
        if (index >= 0) sections.splice(index, 1)
      }
    },
  })
  const dispose = await mountMcpTools(ctx, home)
  assert.equal(sections.length, 1)
  assert.equal(sections[0]?.name, 'mcp-resources')
  assert.match(sections[0]?.text ?? '', /"fake"/)
  assert.match(sections[0]?.text ?? '', /list_mcp_resources/)
  dispose()
  assert.equal(sections.length, 0, 'dispose 时撤掉提示词段')
  await ctx.fiber.dispose()

  // 没有服务器：不注册共享工具，也不注册提示词段。
  const emptyHome = await homeWith(undefined)
  const emptyCtx = new Context()
  await emptyCtx.use(ToolRegistry)
  const emptySections: SectionSnapshot[] = []
  emptyCtx.provide('context', {
    registerSection(section: SectionSnapshot): () => void {
      emptySections.push(section)
      return () => {}
    },
  })
  const emptyDispose = await mountMcpTools(emptyCtx, emptyHome)
  try {
    const names = emptyCtx.tools.schemas().map((schema) => schema.name)
    assert.deepEqual(names, [])
    assert.deepEqual(emptySections, [])
  } finally {
    emptyDispose()
    await emptyCtx.fiber.dispose()
  }
})

test('6) 一个服务器起不来时不阻断其它服务器，资源工具对该服务器报错', async () => {
  const home = await homeWith([
    fakeServer(),
    { name: 'broken', command: 'new-harness-definitely-not-a-real-command', args: [] },
  ])
  const ctx = new Context()
  await ctx.use(ToolRegistry)
  const dispose = await mountMcpTools(ctx, home)
  try {
    const names = ctx.tools.schemas().map((schema) => schema.name)
    assert.ok(names.includes('fake__echo'), names.join(','))
    assert.ok(names.includes('list_mcp_resources'), names.join(','))
    assert.equal(names.some((name) => name.startsWith('broken__')), false)

    const good = await ctx.tools.execute([
      { callId: 'c1', name: 'list_mcp_resources', arguments: JSON.stringify({ server: 'fake' }) },
    ])
    assert.match(good.results[0]?.content ?? '', /mem:\/\/note/)

    const broken = await ctx.tools.execute([
      { callId: 'c2', name: 'list_mcp_resources', arguments: JSON.stringify({ server: 'broken' }) },
    ])
    assert.equal(broken.results[0]?.isError, true)
    assert.match(broken.results[0]?.content ?? '', /"broken" is not available/)
  } finally {
    dispose()
    await ctx.fiber.dispose()
  }
})
