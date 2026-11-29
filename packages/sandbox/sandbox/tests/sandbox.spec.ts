/**
 * sandbox seam 的契约测试：拒绝错误类、服务注册名与随 context 释放。
 *
 * provider 的目录/子串规则在 provider 包测；这里钉住消费方可依赖的错误形状：
 * `SandboxDeniedError` 能被 `instanceof` 区分，且 `name` 不被压缩后丢失。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context, Service } from 'cordis'
import { SandboxDeniedError, SandboxService } from '../src/index.ts'
import type { SandboxPrepared, SandboxRequest } from '../src/index.ts'

/** 只做放行的最小 provider。 */
class StubSandboxProvider extends SandboxService {
  /**
   * @param request - 命令与目录。
   * @returns 原样放行。
   */
  async prepare(request: SandboxRequest): Promise<SandboxPrepared> {
    return { command: request.command, cwd: request.cwd }
  }
}

test('1) SandboxDeniedError 保留 instanceof、name 与 message', () => {
  const error = new SandboxDeniedError('command denied by sandbox: contains "rm "')
  assert.equal(error instanceof SandboxDeniedError, true)
  assert.equal(error instanceof Error, true)
  assert.equal(error.name, 'SandboxDeniedError')
  assert.equal(error.message, 'command denied by sandbox: contains "rm "')
  // 与普通 Error 可区分：消费方按 instanceof 判断「是拒绝」而不是「任意失败」。
  assert.equal(new Error('boom') instanceof SandboxDeniedError, false)
})

test('2) 拒绝穿过 async prepare 后 instanceof 仍成立', async () => {
  const ctx = new Context()
  class Denying extends StubSandboxProvider {
    /**
     * @param request - 命令与目录。
     * @returns 永不返回。
     */
    override async prepare(request: SandboxRequest): Promise<SandboxPrepared> {
      throw new SandboxDeniedError(`cwd "${request.cwd}" escapes the sandbox root`)
    }
  }
  const sandbox = new Denying(ctx)
  await assert.rejects(
    () => sandbox.prepare({ command: 'echo ok', cwd: '/outside' }),
    (error: unknown) => error instanceof SandboxDeniedError,
  )
  await ctx.fiber.dispose()
})

test('3) provider 以 sandbox 名注册到 ctx，访问器与 Service 类型一致', async () => {
  const ctx = new Context()
  const provider = new StubSandboxProvider(ctx)
  assert.equal(provider instanceof Service, true)
  // cordis 的访问器返回 service 的代理对象，能通过 `instanceof` 认出 provider。
  assert.equal(ctx.sandbox instanceof SandboxService, true)
  assert.equal(ctx.get('sandbox') instanceof SandboxService, true)
  assert.equal(typeof ctx.sandbox.prepare, 'function')
  assert.deepEqual(await provider.prepare({ command: 'echo ok', cwd: '.' }), { command: 'echo ok', cwd: '.' })
  await ctx.fiber.dispose()
})

test('4) context 释放后 sandbox 服务随之卸载', async () => {
  const ctx = new Context()
  new StubSandboxProvider(ctx)
  await ctx.fiber.dispose()
  assert.equal(ctx.get('sandbox'), undefined)
})
