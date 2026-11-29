/**
 * shell seam 的契约测试：服务注册名、结果形状与随 context 释放。
 *
 * 命令怎么跑、超时与输出截断属于 provider；这里只钉住定义包导出的接口：
 * provider 以 `shell` 名注册，消费方从 `ctx.shell` 调用 `run()`。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context, Service } from 'cordis'
import { ShellService } from '../src/index.ts'
import type { ShellRequest, ShellResult } from '../src/index.ts'

/** 不启动进程的最小 provider；回显固定结果。 */
class StubShellProvider extends ShellService {
  /** 收到的请求，按调用顺序。 */
  readonly seen: ShellRequest[] = []

  /**
   * @param request - 命令请求。
   * @returns 固定成功的空结果。
   */
  async run(request: ShellRequest): Promise<ShellResult> {
    this.seen.push(request)
    return { exitCode: 0, signal: null, output: '', truncated: false, timedOut: false }
  }
}

test('1) provider 以 shell 名注册到 ctx，访问器与 Service 类型一致', async () => {
  const ctx = new Context()
  const provider = new StubShellProvider(ctx)
  assert.equal(provider instanceof Service, true)
  // cordis 的访问器返回 service 的代理对象，能通过 `instanceof` 认出 provider。
  assert.equal(ctx.shell instanceof ShellService, true)
  assert.equal(ctx.get('shell') instanceof ShellService, true)
  assert.equal(typeof ctx.shell.run, 'function')
  await ctx.fiber.dispose()
})

test('2) run 原样收到请求，结果字段齐全', async () => {
  const ctx = new Context()
  const provider = new StubShellProvider(ctx)
  const request: ShellRequest = { command: 'echo ok', cwd: '.', timeoutMs: 1000, maxOutputBytes: 1024 }
  const result = await provider.run(request)
  assert.equal(provider.seen[0], request)
  assert.deepEqual(result, { exitCode: 0, signal: null, output: '', truncated: false, timedOut: false })
  await ctx.fiber.dispose()
})

test('3) context 释放后 shell 服务随之卸载', async () => {
  const ctx = new Context()
  new StubShellProvider(ctx)
  await ctx.fiber.dispose()
  assert.equal(ctx.get('shell'), undefined)
})
