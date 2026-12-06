/**
 * tools 包的契约测试：声明/查找/schema、域层覆盖与域链、重名、disposer、
 * 批量执行顺序、未知工具、参数解析失败、工具抛错、并发上限与取消、
 * guard、deferred 激活。
 *
 * 域一律用真的 `createScope()` 建，注册表里没有字符串键。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from 'cordis'
import { createScope } from '@new-harness/scope'
import ToolRegistry from '../src/index.ts'
import type { ToolDefinition } from '../src/index.ts'

/** 在全新 context 上启动工具服务。 */
async function boot(): Promise<Context> {
  const ctx = new Context()
  await ctx.use(ToolRegistry)
  return ctx
}

/** 一个只回显参数的工具声明。 */
function echo(name: string): ToolDefinition {
  return {
    name,
    description: `${name} tool`,
    parameters: { type: 'object' },
    execute(input) {
      return { content: JSON.stringify(input) }
    },
  }
}

/** 一个固定返回 `body` 的工具声明，用来分辨同名工具来自哪一层。 */
function marker(name: string, body: string): ToolDefinition {
  return {
    name,
    description: `${name}:${body}`,
    parameters: { type: 'object' },
    execute() {
      return { content: body }
    },
  }
}

test('declare registers a tool and schemas expose name/description/parameters', async () => {
  const ctx = await boot()
  ctx.tools.declare(echo('echo'))
  assert.deepEqual(ctx.tools.schemas(), [
    { name: 'echo', description: 'echo tool', parameters: { type: 'object' } },
  ])
  await ctx.fiber.dispose()
})

test('duplicate tool names are rejected within a layer', async () => {
  const ctx = await boot()
  const scope = createScope(ctx, 'agent-1')
  ctx.tools.declare(echo('echo'))
  assert.throws(() => ctx.tools.declare(echo('echo')), /tool "echo" is already declared/)
  ctx.tools.declare(echo('echo'), { scope })
  assert.throws(() => ctx.tools.declare(echo('echo'), { scope }), /tool "echo" is already declared in scope "agent-1"/)
  await ctx.fiber.dispose()
})

test('disposing a declaration removes only that tool', async () => {
  const ctx = await boot()
  const disposeA = ctx.tools.declare(echo('a'))
  ctx.tools.declare(echo('b'))
  assert.deepEqual(ctx.tools.schemas().map((tool) => tool.name), ['a', 'b'])

  disposeA()
  assert.deepEqual(ctx.tools.schemas().map((tool) => tool.name), ['b'])
  ctx.tools.declare(echo('a'))
  disposeA()
  assert.deepEqual(ctx.tools.schemas().map((tool) => tool.name), ['b', 'a'])
  await ctx.fiber.dispose()
})

test('execute runs calls and preserves input order', async () => {
  const ctx = await boot()
  ctx.tools.declare(echo('echo'))
  const execution = await ctx.tools.execute([
    { callId: 'c1', name: 'echo', arguments: '{"n":1}' },
    { callId: 'c2', name: 'echo', arguments: '{"n":2}' },
  ])
  assert.deepEqual(execution.results.map((result) => result.callId), ['c1', 'c2'])
  assert.deepEqual(execution.results.map((result) => result.content), ['{"n":1}', '{"n":2}'])
  assert.deepEqual(execution.results.map((result) => result.isError), [false, false])
})

test('工具返回图片块时带进结果；内联 base64 或坏形状变成失败结果', async () => {
  const ctx = await boot()
  const ref = {
    id: 'a'.repeat(64),
    mediaType: 'image/png' as const,
    size: 8,
    sha256: 'a'.repeat(64),
    width: 640,
    height: 480,
  }
  ctx.tools.declare({
    name: 'screenshot',
    description: 'screenshot',
    parameters: { type: 'object' },
    execute() {
      return {
        content: 'ok',
        blocks: [
          { type: 'text', text: 'ok' },
          { type: 'image', attachment: ref },
        ],
      }
    },
  })
  ctx.tools.declare({
    name: 'inline',
    description: 'inline image',
    parameters: { type: 'object' },
    execute() {
      // 工具必须返回已存在的引用；内联字节不是合法形状。
      return {
        content: 'x',
        blocks: [{ type: 'image', mediaType: 'image/png', data: 'AAAA' }],
      } as never
    },
  })

  const execution = await ctx.tools.execute([
    { callId: 'c1', name: 'screenshot', arguments: '{}' },
    { callId: 'c2', name: 'inline', arguments: '{}' },
  ])
  assert.equal(execution.results[0]?.isError, false)
  assert.deepEqual(execution.results[0]?.blocks, [
    { type: 'text', text: 'ok' },
    { type: 'image', attachment: ref },
  ])
  assert.equal(execution.results[1]?.isError, true)
  assert.match(execution.results[1]?.content ?? '', /returned invalid blocks/)
  // 纯文本结果没有 blocks 字段。
  const plain = await ctx.tools.execute([{ callId: 'c3', name: 'echo', arguments: '{}' }])
  assert.equal('blocks' in (plain.results[0] ?? {}), false)
})

test('unknown tools become error results without failing the batch', async () => {
  const ctx = await boot()
  ctx.tools.declare(echo('echo'))
  const execution = await ctx.tools.execute([
    { callId: 'c1', name: 'missing', arguments: '{}' },
    { callId: 'c2', name: 'echo', arguments: '{}' },
  ])
  assert.equal(execution.results[0]?.isError, true)
  assert.match(execution.results[0]?.content ?? '', /unknown tool "missing"/)
  assert.equal(execution.results[1]?.isError, false)
})

test('invalid JSON arguments become an error result', async () => {
  const ctx = await boot()
  ctx.tools.declare(echo('echo'))
  const execution = await ctx.tools.execute([{ callId: 'c1', name: 'echo', arguments: '{oops' }])
  assert.equal(execution.results[0]?.isError, true)
  assert.match(execution.results[0]?.content ?? '', /invalid JSON arguments/)
})

test('a throwing tool becomes an error result', async () => {
  const ctx = await boot()
  ctx.tools.declare({
    name: 'boom',
    description: 'boom',
    parameters: { type: 'object' },
    execute() {
      throw new Error('kaboom')
    },
  })
  const execution = await ctx.tools.execute([{ callId: 'c1', name: 'boom', arguments: '{}' }])
  assert.equal(execution.results[0]?.isError, true)
  assert.match(execution.results[0]?.content ?? '', /tool "boom" failed: kaboom/)
})

test('concurrency never exceeds maxParallelToolCalls', async () => {
  const ctx = await boot()
  let active = 0
  let peak = 0
  ctx.tools.declare({
    name: 'slow',
    description: 'slow',
    parameters: { type: 'object' },
    async execute() {
      active += 1
      peak = Math.max(peak, active)
      await new Promise((resolve) => setTimeout(resolve, 5))
      active -= 1
      return { content: 'done' }
    },
  })
  const calls = Array.from({ length: 6 }, (_, index) => ({
    callId: `c${index}`,
    name: 'slow',
    arguments: '{}',
  }))
  const execution = await ctx.tools.execute(calls, { maxParallelToolCalls: 2 })
  assert.equal(execution.results.length, 6)
  assert.ok(peak <= 2, `peak concurrency ${peak} exceeded 2`)
})

test('an aborted signal stops scheduling further calls', async () => {
  const ctx = await boot()
  ctx.tools.declare({
    name: 'hold',
    description: 'hold',
    parameters: { type: 'object' },
    execute(_input, context) {
      return new Promise((_resolve, reject) => {
        context.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    },
  })
  const controller = new AbortController()
  const pending = ctx.tools.execute(
    [
      { callId: 'c1', name: 'hold', arguments: '{}' },
      { callId: 'c2', name: 'hold', arguments: '{}' },
    ],
    { signal: controller.signal, maxParallelToolCalls: 1 },
  )
  controller.abort()
  await assert.rejects(pending, /aborted/)
})

test('empty call lists resolve to empty results', async () => {
  const ctx = await boot()
  const execution = await ctx.tools.execute([])
  assert.deepEqual(execution.results, [])
})

test('guard 可以拦截调用，默认 isError', async () => {
  const ctx = await boot()
  let executed = false
  ctx.tools.declare({
    name: 'mutate',
    description: 'mutate',
    parameters: { type: 'object' },
    execute: () => {
      executed = true
      return { content: 'done' }
    },
  })
  const off = ctx.tools.use((call) => (
    call.name === 'mutate' ? { content: 'blocked by policy' } : undefined
  ))
  const execution = await ctx.tools.execute([
    { callId: 'c1', name: 'mutate', arguments: '{}' },
  ])
  assert.equal(execution.results[0]?.content, 'blocked by policy')
  assert.equal(execution.results[0]?.isError, true)
  assert.equal(executed, false)

  off()
  const allowed = await ctx.tools.execute([
    { callId: 'c2', name: 'mutate', arguments: '{}' },
  ])
  assert.equal(allowed.results[0]?.content, 'done')
  assert.equal(executed, true)
  await ctx.fiber.dispose()
})

test('guard 抛错也变成 blocked 结果', async () => {
  const ctx = await boot()
  ctx.tools.declare(echo('echo'))
  ctx.tools.use(() => {
    throw new Error('nope')
  })
  const execution = await ctx.tools.execute([
    { callId: 'c1', name: 'echo', arguments: '{}' },
  ])
  assert.equal(execution.results[0]?.isError, true)
  assert.match(execution.results[0]?.content ?? '', /blocked: nope/)
  await ctx.fiber.dispose()
})

test('onStart 只在调用真正开始时触发：校验与 guard 通过的调用，先于 execute', async () => {
  const ctx = await boot()
  const order: string[] = []
  ctx.tools.declare({
    name: 'run',
    description: 'run',
    parameters: { type: 'object' },
    execute: () => {
      order.push('execute')
      return { content: 'done' }
    },
  })
  ctx.tools.use((call) => (call.name === 'run' && call.callId === 'c-blocked' ? { content: 'blocked' } : undefined))

  const started: string[] = []
  const execution = await ctx.tools.execute(
    [
      { callId: 'c-ok', name: 'run', arguments: '{}' },
      { callId: 'c-unknown', name: 'missing', arguments: '{}' },
      { callId: 'c-bad-json', name: 'run', arguments: '{oops' },
      { callId: 'c-blocked', name: 'run', arguments: '{}' },
    ],
    {
      onStart: (call) => {
        started.push(call.callId)
        order.push('start')
      },
    },
  )

  // 只有参数、域与 guards 都通过的调用触发了 onStart，且先于 execute。
  assert.deepEqual(started, ['c-ok'])
  assert.deepEqual(order, ['start', 'execute'])
  assert.equal(execution.results[0]?.isError, false)
  assert.equal(execution.results[1]?.isError, true)
  assert.equal(execution.results[2]?.isError, true)
  assert.equal(execution.results[3]?.isError, true)

  // onStart 抛错时该批执行失败，工具不执行。
  order.length = 0
  await assert.rejects(
    ctx.tools.execute([{ callId: 'c-fail', name: 'run', arguments: '{}' }], {
      onStart: () => {
        throw new Error('checkpoint failed')
      },
    }),
    /checkpoint failed/,
  )
  assert.deepEqual(order, [])
  await ctx.fiber.dispose()
})

test('域层声明覆盖全局同名工具，且只在那个域里可见', async () => {
  const ctx = await boot()
  const scope = createScope(ctx, 'agent-1')
  ctx.tools.declare(marker('shared', 'global'))
  ctx.tools.declare(marker('shared', 'scoped'), { scope })

  assert.deepEqual(ctx.tools.schemas().map((tool) => tool.description), ['shared:global'])
  assert.deepEqual(
    ctx.tools.schemas(undefined, scope).map((tool) => tool.description),
    ['shared:scoped'],
  )

  const scoped = await ctx.tools.execute(
    [{ callId: 'c1', name: 'shared', arguments: '{}' }],
    { scope },
  )
  assert.equal(scoped.results[0]?.content, 'scoped')
  const global = await ctx.tools.execute([{ callId: 'c2', name: 'shared', arguments: '{}' }])
  assert.equal(global.results[0]?.content, 'global')
  await ctx.fiber.dispose()
})

test('两层域链近覆盖远，远层独有的工具在内层仍然可见', async () => {
  const ctx = await boot()
  const outer = createScope(ctx, 'outer')
  const inner = createScope(outer.ctx, 'inner')
  ctx.tools.declare(marker('shared', 'global'))
  ctx.tools.declare(marker('shared', 'outer'), { scope: outer })
  ctx.tools.declare(marker('shared', 'inner'), { scope: inner })
  ctx.tools.declare(marker('outer_only', 'O'), { scope: outer })

  assert.deepEqual(
    ctx.tools.schemas(undefined, inner).map((tool) => tool.description),
    ['shared:inner', 'outer_only:O'],
  )
  assert.deepEqual(
    ctx.tools.schemas(undefined, outer).map((tool) => tool.description),
    ['shared:outer', 'outer_only:O'],
  )

  const execution = await ctx.tools.execute(
    [
      { callId: 'c1', name: 'shared', arguments: '{}' },
      { callId: 'c2', name: 'outer_only', arguments: '{}' },
    ],
    { scope: inner },
  )
  assert.deepEqual(execution.results.map((result) => result.content), ['inner', 'O'])
  await ctx.fiber.dispose()
})

test('两个兄弟域互不可见', async () => {
  const ctx = await boot()
  const first = createScope(ctx, 'first')
  const second = createScope(ctx, 'second')
  ctx.tools.declare(marker('only_first', 'F'), { scope: first })
  ctx.tools.declare(marker('only_second', 'S'), { scope: second })

  assert.deepEqual(ctx.tools.schemas(undefined, first).map((tool) => tool.name), ['only_first'])
  assert.deepEqual(ctx.tools.schemas(undefined, second).map((tool) => tool.name), ['only_second'])

  const denied = await ctx.tools.execute(
    [{ callId: 'c1', name: 'only_second', arguments: '{}' }],
    { scope: first },
  )
  assert.equal(denied.results[0]?.isError, true)
  assert.match(denied.results[0]?.content ?? '', /unknown tool "only_second"/)
  await ctx.fiber.dispose()
})

test('省略域时按调用方所在的域解析声明、schema 与执行', async () => {
  const ctx = await boot()
  ctx.tools.declare(echo('global_tool'))
  const scope = createScope(ctx, 'agent-1')

  let declared: readonly string[] = []
  let content = ''
  const fiber = scope.ctx.inject(['tools'], async (caller) => {
    caller.tools.declare(echo('agent_tool'))
    declared = caller.tools.schemas().map((tool) => tool.name)
    const execution = await caller.tools.execute([
      { callId: 'c1', name: 'agent_tool', arguments: '{"n":1}' },
    ])
    content = execution.results[0]?.content ?? ''
  })
  await fiber

  assert.deepEqual(declared, ['global_tool', 'agent_tool'])
  assert.equal(content, '{"n":1}')
  // 域外的解析看不到这条声明。
  assert.deepEqual(ctx.tools.schemas().map((tool) => tool.name), ['global_tool'])

  // 声明归调用方：caller fiber 释放后声明撤回，域本身还活着。
  await fiber.dispose()
  assert.deepEqual(ctx.tools.schemas(undefined, scope).map((tool) => tool.name), ['global_tool'])
  await ctx.fiber.dispose()
})

test('restrict 按域生效，disposer 撤回后恢复', async () => {
  const ctx = await boot()
  const scope = createScope(ctx, 'agent-1')
  ctx.tools.declare(echo('a'))
  ctx.tools.declare(echo('b'))
  const remove = ctx.tools.restrict(scope, { allow: ['a'] })
  assert.deepEqual(ctx.tools.schemas(undefined, scope).map((tool) => tool.name), ['a'])

  const denied = await ctx.tools.execute(
    [{ callId: 'c1', name: 'b', arguments: '{}' }],
    { scope },
  )
  assert.equal(denied.results[0]?.isError, true)
  assert.match(denied.results[0]?.content ?? '', /not available in this scope/)

  // 限制只作用于该域；全局解析不受影响。
  assert.deepEqual(ctx.tools.schemas().map((tool) => tool.name), ['a', 'b'])

  remove()
  assert.deepEqual(ctx.tools.schemas(undefined, scope).map((tool) => tool.name), ['a', 'b'])
  await ctx.fiber.dispose()
})

test('restrict 的 deny 生效，域销毁后限制随层一起消失', async () => {
  const ctx = await boot()
  const scope = createScope(ctx, 'agent-1')
  ctx.tools.declare(echo('a'))
  ctx.tools.declare(echo('b'))
  ctx.tools.restrict(scope, { deny: ['b'] })
  assert.deepEqual(ctx.tools.schemas(undefined, scope).map((tool) => tool.name), ['a'])

  await scope.ctx.fiber.dispose()
  // 域销毁后按该域解析只剩全局层，限制不再参与。
  assert.deepEqual(ctx.tools.schemas(undefined, scope).map((tool) => tool.name), ['a', 'b'])
  await ctx.fiber.dispose()
})

test('域销毁后它的层整层消失，同名全局工具重新浮现', async () => {
  const ctx = await boot()
  const scope = createScope(ctx, 'agent-1')
  ctx.tools.declare(marker('shared', 'global'))
  ctx.tools.declare(marker('shared', 'scoped'), { scope })
  assert.deepEqual(ctx.tools.schemas(undefined, scope).map((tool) => tool.description), ['shared:scoped'])

  await scope.ctx.fiber.dispose()
  assert.deepEqual(ctx.tools.schemas(undefined, scope).map((tool) => tool.description), ['shared:global'])
  await ctx.fiber.dispose()
})

test('deferred 工具默认不进 schemas，激活后可见，disposer 撤销', async () => {
  const ctx = await boot()
  ctx.tools.declare(echo('plain'))
  ctx.tools.declare(echo('lazy'), { deferred: true })

  assert.deepEqual(ctx.tools.schemas().map((tool) => tool.name), ['plain'])
  assert.deepEqual(ctx.tools.listDeferred(), ['lazy'])

  const release = ctx.tools.activate('lazy')
  assert.deepEqual(ctx.tools.schemas().map((tool) => tool.name), ['plain', 'lazy'])
  assert.deepEqual(ctx.tools.listDeferred(), [])

  release()
  assert.deepEqual(ctx.tools.schemas().map((tool) => tool.name), ['plain'])
  assert.deepEqual(ctx.tools.listDeferred(), ['lazy'])
  await ctx.fiber.dispose()
})

test('重复 activate 栈式叠加，每个 disposer 只撤一层且可重复调用', async () => {
  const ctx = await boot()
  ctx.tools.declare(echo('lazy'), { deferred: true })

  const first = ctx.tools.activate('lazy')
  const second = ctx.tools.activate('lazy')
  first()
  assert.deepEqual(ctx.tools.schemas().map((tool) => tool.name), ['lazy'])
  second()
  assert.deepEqual(ctx.tools.schemas().map((tool) => tool.name), [])
  second()
  assert.deepEqual(ctx.tools.listDeferred(), ['lazy'])
  await ctx.fiber.dispose()
})

test('listDeferred 按声明顺序，未声明工具 activate 抛错，非 deferred 不在列表里', async () => {
  const ctx = await boot()
  ctx.tools.declare(echo('first'), { deferred: true })
  ctx.tools.declare(echo('plain'))
  ctx.tools.declare(echo('second'), { deferred: true })

  assert.deepEqual(ctx.tools.listDeferred(), ['first', 'second'])
  assert.throws(() => ctx.tools.activate('missing'), /unknown tool "missing"/)

  const release = ctx.tools.activate('first')
  assert.deepEqual(ctx.tools.listDeferred(), ['second'])
  release()
  assert.deepEqual(ctx.tools.listDeferred(), ['first', 'second'])
  await ctx.fiber.dispose()
})

test('activate 挂在调用方 fiber 上：子 fiber 释放撤一层，父 context 的激活不受影响', async () => {
  const ctx = await boot()
  ctx.tools.declare(echo('lazy'), { deferred: true })

  // 父 context 先压一层。
  const releaseParent = ctx.tools.activate('lazy')

  // 子 fiber 里再压一层；这一层随子 fiber 一起释放。
  let releaseChild: (() => void) | undefined
  const fiber = ctx.inject(['tools'], (inner) => {
    releaseChild = inner.tools.activate('lazy')
  })
  await fiber
  assert.equal(typeof releaseChild, 'function')
  assert.deepEqual(ctx.tools.listDeferred(), [])

  await fiber.dispose()
  // 子 fiber 那一层被自动撤掉，父 context 的激活仍然有效。
  assert.deepEqual(ctx.tools.schemas().map((tool) => tool.name), ['lazy'])
  assert.deepEqual(ctx.tools.listDeferred(), [])

  releaseParent()
  assert.deepEqual(ctx.tools.listDeferred(), ['lazy'])
  assert.deepEqual(ctx.tools.schemas().map((tool) => tool.name), [])

  // 已被 fiber 自动撤销的那一层，其 disposer 再调用仍是幂等的空操作。
  releaseChild?.()
  assert.deepEqual(ctx.tools.listDeferred(), ['lazy'])
  await ctx.fiber.dispose()
})

test('deferred 与域/restrict：激活只影响 schema，执行路径不变', async () => {
  const ctx = await boot()
  const scope = createScope(ctx, 'agent-1')
  ctx.tools.declare(echo('lazy'), { scope, deferred: true })

  const executed = await ctx.tools.execute(
    [{ callId: 'c1', name: 'lazy', arguments: '{}' }],
    { scope },
  )
  assert.equal(executed.results[0]?.isError, false)
  assert.deepEqual(ctx.tools.schemas(undefined, scope).map((tool) => tool.name), [])

  const release = ctx.tools.activate('lazy')
  assert.deepEqual(ctx.tools.schemas(undefined, scope).map((tool) => tool.name), ['lazy'])
  // 激活是注册表级的，但仍然只在该工具自己的域里可见。
  assert.deepEqual(ctx.tools.schemas().map((tool) => tool.name), [])

  ctx.tools.restrict(scope, { deny: ['lazy'] })
  assert.deepEqual(ctx.tools.schemas(undefined, scope).map((tool) => tool.name), [])

  release()
  await ctx.fiber.dispose()
})
