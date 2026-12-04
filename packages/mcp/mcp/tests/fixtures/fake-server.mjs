#!/usr/bin/env node
/**
 * 测试用最小 MCP stdio 服务器：initialize、tools、resources（两页）、
 * resources/templates（两页）、resources/read（文本、二进制、错误）。
 * 只实现契约用到的 JSON-RPC 方法，不联网、不读盘。
 */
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
  const sendError = (code, text) => {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message: text } }) + '\n')
  }
  if (method === 'initialize') {
    send({
      protocolVersion: '2024-11-05',
      capabilities: { tools: {}, resources: {} },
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
    if (params?.cursor === undefined) {
      send({
        resources: [{ uri: 'mem://note', name: 'note', description: 'A note', mimeType: 'text/plain' }],
        nextCursor: 'page2',
      })
      return
    }
    send({
      resources: params.cursor === 'page2'
        ? [{ uri: 'mem://second', name: 'second', mimeType: 'application/json' }]
        : [],
    })
    return
  }
  if (method === 'resources/templates/list') {
    if (params?.cursor === undefined) {
      send({
        resourceTemplates: [{ uriTemplate: 'mem://note/{id}', name: 'note-template', mimeType: 'text/plain' }],
        nextCursor: 'page2',
      })
      return
    }
    send({
      resourceTemplates: params.cursor === 'page2'
        ? [{ uriTemplate: 'mem://blob/{id}', name: 'blob-template' }]
        : [],
    })
    return
  }
  if (method === 'resources/read') {
    if (params?.uri === 'mem://missing') {
      sendError(-32002, 'resource not found')
      return
    }
    if (params?.uri === 'mem://blob') {
      send({
        contents: [{ uri: 'mem://blob', mimeType: 'application/octet-stream', blob: 'QUJDREVGRw==' }],
      })
      return
    }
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
