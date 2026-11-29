/**
 * subprocess seam 的契约测试：服务注册名、句柄形状与随 context 释放。
 *
 * 真正 spawn 进程属于 provider；这里钉住定义包导出的句柄契约：stdout/stderr
 * 是可读流、`exited` 是退出结果的 Promise、`kill()` 可调用。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { Context, Service } from 'cordis'
import { SubprocessService } from '../src/index.ts'
import type { SubprocessHandle, SubprocessRequest } from '../src/index.ts'

/** 不起进程的最小 provider；返回空流与立即退出的句柄。 */
class StubSubprocessProvider extends SubprocessService {
  /** 收到的启动请求，按调用顺序。 */
  readonly seen: SubprocessRequest[] = []
  /** `kill()` 收到的信号。 */
  readonly signals: (NodeJS.Signals | undefined)[] = []

  /**
   * @param request - 启动请求。
   * @returns 空输出、退出码 0 的句柄。
   */
  spawn(request: SubprocessRequest): SubprocessHandle {
    this.seen.push(request)
    return {
      pid: 4242,
      stdout: Readable.from([]),
      stderr: Readable.from([]),
      exited: Promise.resolve({ code: 0, signal: null }),
      kill: (signal?: NodeJS.Signals): void => {
        this.signals.push(signal)
      },
    }
  }
}

test('1) provider 以 subprocess 名注册到 ctx，访问器与 Service 类型一致', async () => {
  const ctx = new Context()
  const provider = new StubSubprocessProvider(ctx)
  assert.equal(provider instanceof Service, true)
  // cordis 的访问器返回 service 的代理对象，能通过 `instanceof` 认出 provider。
  assert.equal(ctx.subprocess instanceof SubprocessService, true)
  assert.equal(ctx.get('subprocess') instanceof SubprocessService, true)
  assert.equal(typeof ctx.subprocess.spawn, 'function')
  await ctx.fiber.dispose()
})

test('2) 句柄的 stdout/stderr、exited 与 kill 可用', async () => {
  const ctx = new Context()
  const provider = new StubSubprocessProvider(ctx)
  const request: SubprocessRequest = { command: 'echo', args: ['ok'], shell: false }
  const handle = provider.spawn(request)
  assert.equal(provider.seen[0], request)
  assert.equal(handle.pid, 4242)
  assert.deepEqual(handle.stdout.read(), null)
  assert.deepEqual(handle.stderr.read(), null)
  assert.deepEqual(await handle.exited, { code: 0, signal: null })
  handle.kill('SIGTERM')
  assert.deepEqual(provider.signals, ['SIGTERM'])
  await ctx.fiber.dispose()
})

test('3) context 释放后 subprocess 服务随之卸载', async () => {
  const ctx = new Context()
  new StubSubprocessProvider(ctx)
  await ctx.fiber.dispose()
  assert.equal(ctx.get('subprocess'), undefined)
})
