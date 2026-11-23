#!/usr/bin/env node
/** 测试用最小 LSP 服务器：Content-Length 分帧，initialize/hover/definition/diagnostics。 */
import { Buffer } from 'node:buffer'

let buffer = Buffer.alloc(0)

/** 写一条 JSON-RPC 消息。 */
function send(message) {
  const body = JSON.stringify(message)
  process.stdout.write(`Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n${body}`)
}

process.stdin.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk])
  for (;;) {
    const end = buffer.indexOf('\r\n\r\n')
    if (end < 0) return
    const header = buffer.subarray(0, end).toString('ascii')
    const match = /Content-Length:\s*(\d+)/i.exec(header)
    if (match === null) {
      buffer = buffer.subarray(end + 4)
      continue
    }
    const length = Number(match[1])
    const start = end + 4
    if (buffer.length < start + length) return
    const body = buffer.subarray(start, start + length).toString('utf8')
    buffer = buffer.subarray(start + length)
    handle(JSON.parse(body))
  }
})

function handle(message) {
  const { id, method, params } = message
  if (method === 'initialize') {
    send({ jsonrpc: '2.0', id, result: { capabilities: { hoverProvider: true, definitionProvider: true } } })
    return
  }
  if (method === 'textDocument/didOpen') {
    send({
      jsonrpc: '2.0',
      method: 'textDocument/publishDiagnostics',
      params: {
        uri: params.textDocument.uri,
        diagnostics: [
          {
            message: 'fake warning',
            severity: 2,
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
          },
        ],
      },
    })
    return
  }
  if (method === 'textDocument/hover') {
    send({ jsonrpc: '2.0', id, result: { contents: { kind: 'markdown', value: 'HOVER' } } })
    return
  }
  if (method === 'textDocument/definition') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        uri: params.textDocument.uri,
        range: { start: { line: 2, character: 3 }, end: { line: 2, character: 5 } },
      },
    })
    return
  }
  if (method === 'shutdown') {
    send({ jsonrpc: '2.0', id, result: null })
    return
  }
  if (id !== undefined) send({ jsonrpc: '2.0', id, result: {} })
}
