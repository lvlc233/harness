/**
 * MCP 客户端的契约测试：配置解析、initialize/tools/list、tools/call、错误与挂载。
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
 * @param config - 写入的配置。
 * @returns home 目录。
 */
async function homeWith(config: unknown) {
  const home = await mkdtemp(join(tmpdir(), 'harness-mcp-'))
  await mkdir(home, { recursive: true })
  await writeFile(join(home, 'mcp.json'), JSON.stringify(config), 'utf8')
  return home
}

test('1) 配置解析：数组与 servers 对象，非法配置报错', async () => {
  const home = await homeWith({ servers: [{ name: 'fake', command: process.execPath, args: [FIXTURE] }] })
  const configs = await loadMcpConfig(home)
  assert.equal(configs[0]?.name, 'fake')

  const bad = await homeWith({ servers: [{ name: 'bad name', command: 'x' }] })
  await assert.rejects(() => loadMcpConfig(bad), /invalid name/)
  const dup = await homeWith([
    { name: 'a', command: 'x' },
    { name: 'a', command: 'y' },
  ])
  await assert.rejects(() => loadMcpConfig(dup), /duplicate/)
})

test('2) 启动、列出工具并调用 echo', async () => {
  const client = new McpClient({ name: 'fake', command: process.execPath, args: [FIXTURE] })
  const tools = await client.start()
  assert.deepEqual(tools.map((tool) => tool.name), ['echo', 'fail'])
  const echoed = await client.callTool('echo', { text: 'hi' })
  assert.equal(echoed.isError, false)
  assert.equal(echoed.content, 'echo:hi')
  const failed = await client.callTool('fail', {})
  assert.equal(failed.isError, true)
  assert.equal(failed.content, 'boom')
  client.close()
})

test('3) mountMcpTools 把远程工具挂成命名空间工具', async () => {
  const home = await homeWith([
    { name: 'fake', command: process.execPath, args: [FIXTURE] },
  ])
  const ctx = new Context()
  await ctx.use(ToolRegistry)
  const dispose = await mountMcpTools(ctx, home)
  const execution = await ctx.tools.execute([
    { callId: 'c1', name: 'fake__echo', arguments: JSON.stringify({ text: 'hello' }) },
  ])
  assert.equal(execution.results[0]?.isError, false)
  assert.equal(execution.results[0]?.content, 'echo:hello')
  dispose()
  await ctx.fiber.dispose()
})
