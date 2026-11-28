#!/usr/bin/env node
/** 测试用最小 MCP stdio 服务器：initialize、tools/list、tools/call。 */
import { createInterface } from 'node:readline'

const lines = createInterface({ input: process.stdin })
lines.on('line', (line) => {
  if (line.trim() === '') return
  let message
  try {
    message = JSON.parse(line)
  } catch {
    return
  }
  const { id, method, params } = message
  if (id === undefined) return
  const send = (result) => {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n')
  }
  if (method === 'initialize') {
    send({
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'fake-mcp', version: '0.0.0' },
    })
    return
  }
  if (method === 'tools/list') {
    send({
      tools: [
        {
          name: 'echo',
          description: 'Echo the given text',
          inputSchema: {
            type: 'object',
            properties: { text: { type: 'string' } },
            required: ['text'],
          },
        },
        {
          name: 'fail',
          description: 'Always fail',
          inputSchema: { type: 'object', properties: {} },
        },
      ],
    })
    return
  }
  if (method === 'resources/list') {
    send({ resources: [{ uri: 'mem://note', name: 'note', description: 'A note', mimeType: 'text/plain' }] })
    return
  }
  if (method === 'resources/read') {
    send({ contents: [{ uri: params?.uri ?? 'mem://note', mimeType: 'text/plain', text: 'resource text' }] })
    return
  }
  if (method === 'tools/call') {
    if (params?.name === 'echo') {
      send({ content: [{ type: 'text', text: `echo:${params.arguments?.text ?? ''}` }] })
      return
    }
    send({ content: [{ type: 'text', text: 'boom' }], isError: true })
    return
  }
  send({})
})
