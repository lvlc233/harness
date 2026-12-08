/**
 * 受限子进程里的 handler runner。只从 stdin 读一次请求，import server.mjs，
 * 调对应 action，把结果写 stdout；日志写 stderr，避免污染 JSON。
 *
 * 该进程由 executor 启动：Windows 上在 AppContainer + Job Object 里，叠加 Node
 * 权限模型；其它平台只有 Node 权限模型。两条路径的共同约束是：只能读本次
 * 调用给出的 capability 目录与 runner，不可写、不可 spawn 子进程或 worker。
 */
import { pathToFileURL } from 'node:url'

const serverPath = process.argv[2]
if (serverPath === undefined) {
  process.stdout.write(JSON.stringify({ ok: false, error: 'missing server path' }))
  process.exit(1)
}

let raw = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => { raw += chunk })
process.stdin.on('end', async () => {
  try {
    const request = JSON.parse(raw)
    if (typeof request.actionId !== 'string') throw new Error('missing actionId')
    const args = typeof request.args === 'object' && request.args !== null ? request.args : {}
    const module = await import(pathToFileURL(serverPath).href)
    const handler = module.actions?.[request.actionId]
    if (typeof handler !== 'function') throw new Error(`no handler for ${request.actionId}`)
    const result = await handler({
      state: { read: () => request.state },
      log: (level, message) => process.stderr.write(`[capability:${level}] ${message}\n`),
    }, args)
    process.stdout.write(JSON.stringify({ ok: true, result }))
  } catch (error) {
    process.stdout.write(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }))
    process.exitCode = 1
  }
})
