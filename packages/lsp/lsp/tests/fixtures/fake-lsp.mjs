#!/usr/bin/env node
/**
 * 测试用最小 LSP 服务器：Content-Length 分帧，支持 hover/definition/diagnostics、
 * completion/references/rename/documentSymbol/workspaceSymbol。
 *
 * 可选参数：
 * - `--log <file>`：把收到的每条消息的 `method`/`params` 追加成 JSONL，供测试断言
 *   wire 上的参数，或断言某个请求根本没发出。
 * - `--caps <file>`：用 JSON 文件覆盖 initialize 返回的服务器能力，用来测能力缺失。
 */
import { Buffer } from 'node:buffer'
import { appendFileSync, readFileSync } from 'node:fs'

/**
 * 读一个 `--name value` 形式的参数。
 * @param {string} name - 参数名。
 * @returns {string | undefined} 参数值。
 */
function argOf(name) {
  const index = process.argv.indexOf(name)
  return index > 0 && index + 1 < process.argv.length ? process.argv[index + 1] : undefined
}

const logFile = argOf('--log')
const capsFile = argOf('--caps')

const DEFAULT_CAPABILITIES = {
  hoverProvider: true,
  definitionProvider: true,
  completionProvider: { triggerCharacters: ['.', '"'], resolveProvider: false },
  referencesProvider: true,
  renameProvider: { prepareProvider: false },
  documentSymbolProvider: true,
  workspaceSymbolProvider: true,
}

const capabilities = capsFile === undefined
  ? DEFAULT_CAPABILITIES
  : JSON.parse(readFileSync(capsFile, 'utf8'))

let buffer = Buffer.alloc(0)

/**
 * 写一条 JSON-RPC 消息。
 * @param {unknown} message - 消息。
 */
function send(message) {
  const body = JSON.stringify(message)
  process.stdout.write(`Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n${body}`)
}

/**
 * 把收到的请求记进日志文件。
 * @param {{ method?: string, params?: unknown }} message - 收到的消息。
 */
function record(message) {
  if (logFile === undefined) return
  const line = { method: message.method, params: message.params }
  appendFileSync(logFile, `${JSON.stringify(line)}\n`, 'utf8')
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

/**
 * 处理一条客户端消息。
 * @param {{ id?: unknown, method?: string, params?: any }} message - JSON-RPC 消息。
 */
function handle(message) {
  const { id, method, params } = message
  record(message)
  if (method === 'initialize') {
    send({ jsonrpc: '2.0', id, result: { capabilities } })
    return
  }
  if (method === 'initialized') return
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
  if (method === 'textDocument/completion') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        isIncomplete: true,
        items: [
          {
            label: 'alpha',
            kind: 2,
            detail: 'fn alpha(): void',
            documentation: { kind: 'markdown', value: 'Alpha docs' },
          },
          { label: 'beta', kind: 14 },
        ],
      },
    })
    return
  }
  if (method === 'textDocument/references') {
    send({
      jsonrpc: '2.0',
      id,
      result: [
        {
          uri: params.textDocument.uri,
          range: { start: { line: 1, character: 4 }, end: { line: 1, character: 8 } },
        },
        {
          uri: 'file:///tmp/other.ts',
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } },
        },
      ],
    })
    return
  }
  if (method === 'textDocument/rename') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        changes: {
          [params.textDocument.uri]: [
            {
              range: { start: { line: 0, character: 6 }, end: { line: 0, character: 7 } },
              newText: params.newName,
            },
          ],
        },
      },
    })
    return
  }
  if (method === 'textDocument/documentSymbol') {
    send({
      jsonrpc: '2.0',
      id,
      result: [
        {
          name: 'Outer',
          kind: 5,
          range: { start: { line: 0, character: 0 }, end: { line: 9, character: 0 } },
          selectionRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 9 } },
          children: [
            {
              name: 'inner',
              kind: 6,
              detail: 'returns void',
              range: { start: { line: 2, character: 2 }, end: { line: 3, character: 2 } },
              selectionRange: { start: { line: 2, character: 2 }, end: { line: 2, character: 8 } },
            },
          ],
        },
      ],
    })
    return
  }
  if (method === 'workspace/symbol') {
    send({
      jsonrpc: '2.0',
      id,
      result: [
        {
          name: 'Widget',
          kind: 5,
          location: {
            uri: 'file:///tmp/widget.ts',
            range: { start: { line: 4, character: 0 }, end: { line: 5, character: 0 } },
          },
        },
      ],
    })
    return
  }
  if (method === 'shutdown') {
    send({ jsonrpc: '2.0', id, result: null })
    return
  }
  if (id !== undefined) send({ jsonrpc: '2.0', id, result: {} })
}
