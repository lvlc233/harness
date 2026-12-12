/**
 * 后台任务的契约测试：状态机与输出环、模型游标与人类观察、owner 隔离、
 * 生命周期事件、并发上限与释放。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import RecordStore from '@new-harness/record'
import ToolRegistry from '@new-harness/tools'
import { LocalSandboxProvider } from '@new-harness/sandbox-local'
import { LocalSubprocessProvider } from '@new-harness/subprocess-local'
import { JobsService, mountJobTools } from '../src/index.ts'
import type { JobView } from '../src/index.ts'

/**
 * 挂载任务工具。
 * @param approve - 审批函数。
 * @param deny - sandbox 的拒绝子串；省略表示不拒绝任何命令。
 * @returns context 与执行器。
 */
async function boot(approve: (request: { command: string }) => boolean = () => true, deny?: readonly string[]) {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-jobs-'))
  const ctx = new Context()
  await ctx.use(ToolRegistry)
  new LocalSubprocessProvider(ctx)
  new LocalSandboxProvider(ctx, { root: cwd, ...(deny === undefined ? {} : { deny }) })
  mountJobTools(ctx, { cwd, approve, timeoutMs: 5000, retainBytes: 4096 })
  const run = async (name: string, input: unknown) => {
    const execution = await ctx.tools.execute([
      { callId: 'c1', name, arguments: JSON.stringify(input) },
    ])
    return execution.results[0]!
  }
  return { ctx, cwd, run }
}

/**
 * 轮询 `job_output` 直到任务结算。
 * @param run - 执行器。
 * @param id - 任务 id。
 * @param offset - 每次读取是否带 offset（避免消耗游标）。
 * @returns 最后一次读到的 JSON。
 */
async function waitJob(
  run: (name: string, input: unknown) => Promise<{ content: string; isError?: boolean }>,
  id: string,
  offset?: number,
): Promise<{ status: string; output: string; exitCode?: number | null; detail?: string; nextOffset: number }> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const raw = await run('job_output', { id, ...(offset === undefined ? {} : { offset }) })
    const read = JSON.parse(raw.content) as {
      status: string
      output: string
      exitCode?: number | null
      detail?: string
      nextOffset: number
    }
    if (read.status !== 'running' && read.status !== 'stopping') return read
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error('job did not finish')
}

test('1) 启动任务、读输出（模型游标推进）与列表', async () => {
  const { ctx, run } = await boot()
  const started = await run('job_start', {
    command: 'node -e "console.log(\'first\'); setTimeout(() => console.log(\'second\'), 50)"',
  })
  assert.equal(started.isError, false)
  const info = JSON.parse(started.content) as JobView
  assert.equal(info.status, 'running')
  assert.match(info.id, /^shell-[0-9a-f]{16}$/)
  // 轮询用 offset 读取，不消耗模型游标，所以能看到全部输出。
  const read = await waitJob(run, info.id, 0)
  assert.equal(read.status, 'completed')
  assert.equal(read.exitCode, 0)
  assert.match(read.output, /first/)
  assert.match(read.output, /second/)

  // 模型侧读取从游标 0 读到末尾，推进到总字节数。
  const consumed = JSON.parse((await run('job_output', { id: info.id })).content) as {
    output: string
    nextOffset: number
    from: number
  }
  assert.match(consumed.output, /first/)
  assert.equal(consumed.from, 0)
  assert.equal(consumed.nextOffset, read.nextOffset)

  // 游标已经推进到末尾：下一次不带 offset 的读取没有新内容。
  const again = JSON.parse((await run('job_output', { id: info.id })).content) as {
    output: string
    nextOffset: number
    from: number
  }
  assert.equal(again.output, '')
  assert.equal(again.from, again.nextOffset)

  // 带 offset 的读取不消耗游标，能重读保留输出。
  const replay = JSON.parse((await run('job_output', { id: info.id, offset: 0 })).content) as {
    output: string
    nextOffset: number
  }
  assert.match(replay.output, /first/)
  assert.equal(replay.nextOffset >= 5, true)

  const list = JSON.parse((await run('job_list', {})).content) as JobView[]
  assert.equal(list.some((job) => job.id === info.id), true)
  await ctx.fiber.dispose()
})

test('2) kill 让任务结算为 killed 并写明原因', async () => {
  const { ctx, run } = await boot()
  const started = await run('job_start', { command: 'node -e "setInterval(() => {}, 1000); setTimeout(() => process.exit(0), 15000)"' })
  const info = JSON.parse(started.content) as JobView
  const killed = JSON.parse((await run('job_kill', { id: info.id })).content) as JobView & { detail?: string }
  assert.equal(killed.status, 'killed')
  assert.match(killed.detail ?? '', /cancelled by the model/)
  await ctx.fiber.dispose()
})

test('3) 运行期环有上限；结算保留未消费字节，终态读取后才收到结算上限', async () => {
  const ctx = new Context()
  await ctx.use(RecordStore)
  const service = new JobsService(ctx, { retainBytes: 32, settledRetainBytes: 16 })
  const trimmed = await service.start({
    kind: 'shell',
    label: 'spam',
    owner: 'owner-a',
    run: async (handle) => {
      handle.append('stdout', 'x'.repeat(100))
      return { status: 'completed', exitCode: 0 }
    },
  })
  const done = await service.wait(trimmed.id, 'owner-a', 2000)
  assert.equal(done.timedOut, false)
  // 运行期保留量已经生效：环只留最后 32 字节，模型没读过的更早字节已经丢了。
  assert.equal(done.job.outputBytes, 100)
  assert.equal(done.job.retainedBytes <= 32, true)
  const readAtStart = service.readAt(trimmed.id, 'owner-a', 0)
  assert.equal(readAtStart.lostBytes >= 60, true, `lost ${readAtStart.lostBytes}`)
  assert.equal(readAtStart.output.length <= 32, true)
  // 模型侧读取从游标开始：从环起点读到末尾，游标推进到总字节数。
  const read = service.read(trimmed.id, 'owner-a')
  assert.equal(read.nextOffset, 100)
  assert.equal(read.lostBytes >= 0, true)

  // 结算上限：保留量足够时，结算不会丢掉模型还没读过的字节；读完之后才收缩。
  const settleCtx = new Context()
  await settleCtx.use(RecordStore)
  const settleService = new JobsService(settleCtx, { retainBytes: 256, settledRetainBytes: 16 })
  const keep = await settleService.start({
    kind: 'shell',
    label: 'keep',
    owner: 'owner-b',
    run: async (handle) => {
      handle.append('stdout', 'y'.repeat(100))
      return { status: 'completed', exitCode: 0 }
    },
  })
  await settleService.wait(keep.id, 'owner-b', 2000)
  const beforeRead = settleService.get(keep.id, 'owner-b')!
  assert.equal(beforeRead.retainedBytes, 100, '模型未消费的字节必须保留')
  const consumed = settleService.read(keep.id, 'owner-b')
  assert.equal(consumed.output.length, 100)
  const afterRead = settleService.get(keep.id, 'owner-b')!
  assert.equal(afterRead.retainedBytes <= 16, true, '终态读取之后收缩到结算上限')
  await settleCtx.fiber.dispose()
  await ctx.fiber.dispose()
})

test('4) owner 隔离：别人的任务读不到、停不了；无主任务对所有人开放', async () => {
  const ctx = new Context()
  await ctx.use(RecordStore)
  const service = new JobsService(ctx)
  const owned = await service.start({
    kind: 'shell',
    label: 'owned',
    owner: 'owner-a',
    run: async () => ({ status: 'completed', exitCode: 0 }),
  })
  const unowned = await service.start({
    kind: 'shell',
    label: 'unowned',
    run: async () => ({ status: 'completed', exitCode: 0 }),
  })
  await service.wait(owned.id, 'owner-a', 2000)
  await service.wait(unowned.id, undefined, 2000)

  assert.deepEqual(service.list('owner-a').map((job) => job.id).sort(), [owned.id, unowned.id].sort())
  assert.deepEqual(service.list('owner-b').map((job) => job.id), [unowned.id])
  assert.deepEqual(service.list().map((job) => job.id), [unowned.id])
  assert.equal(service.get(owned.id, 'owner-b'), undefined)
  assert.equal(service.get(owned.id, 'owner-a')?.status, 'completed')
  assert.throws(() => service.read(owned.id, 'owner-b'), /unknown or not visible/)
  await assert.rejects(() => service.kill(owned.id, 'owner-b'), /unknown or not visible/)
  await ctx.fiber.dispose()
})

test('5) 生命周期事件写进 owner 的 record：job/start + job/end', async () => {
  const ctx = new Context()
  await ctx.use(RecordStore)
  const record = ctx.records.create({ kind: 'memory' })
  const owner = String(record.id)
  const service = new JobsService(ctx)
  const job = await service.start({
    kind: 'shell',
    label: 'echo hi',
    owner,
    tool: 'job_start',
    run: async (handle) => {
      handle.append('stdout', 'hi\n')
      return { status: 'completed', exitCode: 0 }
    },
  })
  await service.wait(job.id, owner, 2000)
  const events = record.events()
  const start = events.find((event) => event.type === 'job/start')
  const end = events.find((event) => event.type === 'job/end')
  assert.ok(start, '缺少 job/start')
  assert.ok(end, '缺少 job/end')
  assert.deepEqual(start.data, {
    id: job.id,
    kind: 'shell',
    label: 'echo hi',
    startedAt: job.startedAt,
    tool: 'job_start',
  })
  assert.equal((end.data as { id: string }).id, job.id)
  assert.equal((end.data as { status: string }).status, 'completed')
  assert.equal((end.data as { exitCode: number }).exitCode, 0)
  // 生命周期事件不进模型历史。
  assert.equal(record.deriveMessages().length, 0)
  await ctx.fiber.dispose()
})

test('6) 并发上限按 owner 统计，拒绝时不留 id', async () => {
  const ctx = new Context()
  const service = new JobsService(ctx, { maxConcurrentJobsPerOwner: 1 })
  let release: (() => void) | undefined
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const first = await service.start({
    kind: 'shell',
    label: 'slow',
    owner: 'owner-a',
    run: async () => {
      await gate
      return { status: 'completed', exitCode: 0 }
    },
  })
  assert.equal(first.status, 'running')
  await assert.rejects(
    () => service.start({ kind: 'shell', label: 'second', owner: 'owner-a', run: async () => ({ exitCode: 0 }) }),
    /job limit reached/,
  )
  // 别的 owner 不受影响。
  const other = await service.start({
    kind: 'shell',
    label: 'other',
    owner: 'owner-b',
    run: async () => ({ status: 'completed', exitCode: 0 }),
  })
  assert.equal(other.status, 'running')
  release?.()
  await service.wait(first.id, 'owner-a', 2000)
  await service.wait(other.id, 'owner-b', 2000)
  await ctx.fiber.dispose()
})

test('7) 释放时取消运行中的任务并写结算事件', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-jobs-dispose-'))
  const ctx = new Context()
  await ctx.use(ToolRegistry)
  await ctx.use(RecordStore)
  new LocalSubprocessProvider(ctx)
  new LocalSandboxProvider(ctx, { root: cwd })
  const record = ctx.records.create({ kind: 'memory' })
  const owner = String(record.id)
  const agent = { id: 'agent-1', sessionId: owner } as never
  mountJobTools(ctx, { cwd, approve: () => true, timeoutMs: 5000, killTimeoutMs: 1000 })
  const execution = await ctx.tools.execute([
    { callId: 'c1', name: 'job_start', arguments: JSON.stringify({ command: 'node -e "setInterval(() => {}, 1000); setTimeout(() => process.exit(0), 15000)"' }) },
  ], { agent })
  const info = JSON.parse(execution.results[0]!.content) as JobView
  await ctx.fiber.dispose()
  const end = record.events().find((event) => event.type === 'job/end')
  assert.ok(end, '释放后应有 job/end')
  assert.equal((end.data as { id: string }).id, info.id)
  assert.equal((end.data as { status: string }).status, 'killed')
  assert.match(String((end.data as { detail?: string }).detail), /teardown/)
})

test('8) 审批、sandbox 与缺少 sandbox 时仍然失败关闭', async () => {
  const denied = await boot(() => false)
  const rejected = await denied.run('job_start', { command: 'node -e "console.log(1)"' })
  assert.equal(rejected.isError, true)
  assert.match(rejected.content, /rejected/)
  await denied.ctx.fiber.dispose()

  const sandboxed = await boot(() => true, ['blocked'])
  const blocked = await sandboxed.run('job_start', { command: 'echo blocked > never.txt' })
  assert.equal(blocked.isError, true)
  assert.match(blocked.content, /sandbox denied/)
  const allowed = await sandboxed.run('job_start', { command: 'echo fine' })
  assert.equal(allowed.isError, false)
  await sandboxed.ctx.fiber.dispose()

  const cwd = await mkdtemp(join(tmpdir(), 'harness-jobs-nosandbox-'))
  const ctx = new Context()
  await ctx.use(ToolRegistry)
  new LocalSubprocessProvider(ctx)
  mountJobTools(ctx, { cwd, approve: () => true, timeoutMs: 5000 })
  const execution = await ctx.tools.execute([
    { callId: 'c1', name: 'job_start', arguments: JSON.stringify({ command: 'echo runaway' }) },
  ])
  assert.equal(execution.results[0]?.isError, true)
  assert.match(execution.results[0]?.content ?? '', /no sandbox provider mounted/)
  await ctx.fiber.dispose()
})
