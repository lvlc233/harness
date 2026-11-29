/**
 * approval seam 的契约测试：服务注册名、请求原样透传、随 context 释放。
 *
 * 这里只测定义包自己的行为——抽象基类把 provider 挂成 `ctx.approval`，
 * 消费方拿到的是同一个对象；provider 的规则属于 provider 包。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context, Service } from 'cordis'
import { ApprovalService } from '../src/index.ts'
import type { ApprovalRequest } from '../src/index.ts'

/** 记录请求、按命令前缀放行的最小 provider。 */
class StubApprovalProvider extends ApprovalService {
  /** 收到的请求，按调用顺序。 */
  readonly seen: ApprovalRequest[] = []

  /**
   * @param request - 审批请求。
   * @returns `ok` 开头的命令放行，其余拒绝。
   */
  async decide(request: ApprovalRequest): Promise<boolean> {
    this.seen.push(request)
    return request.command.startsWith('ok')
  }
}

test('1) provider 以 approval 名注册到 ctx，访问器与 Service 类型一致', async () => {
  const ctx = new Context()
  const provider = new StubApprovalProvider(ctx)
  assert.equal(provider instanceof Service, true)
  // cordis 的访问器返回 service 的代理对象，能通过 `instanceof` 认出 provider。
  assert.equal(ctx.approval instanceof ApprovalService, true)
  assert.equal(ctx.get('approval') instanceof ApprovalService, true)
  assert.equal(typeof ctx.approval.decide, 'function')
  await ctx.fiber.dispose()
})

test('2) decide 原样收到请求对象，不复制也不改写', async () => {
  const ctx = new Context()
  const provider = new StubApprovalProvider(ctx)
  const request: ApprovalRequest = { kind: 'command', command: 'ok now', cwd: '.', tool: 'run_command' }
  assert.equal(await provider.decide(request), true)
  assert.equal(provider.seen[0], request)
  assert.equal(await provider.decide({ kind: 'command', command: 'deny', cwd: '.' }), false)
  assert.equal(provider.seen[1]?.tool, undefined)
  await ctx.fiber.dispose()
})

test('3) context 释放后 approval 服务随之卸载', async () => {
  const ctx = new Context()
  new StubApprovalProvider(ctx)
  assert.notEqual(ctx.get('approval'), undefined)
  await ctx.fiber.dispose()
  assert.equal(ctx.get('approval'), undefined)
})
