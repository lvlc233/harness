/**
 * 任务 API 的契约测试：`/api/jobs` 列表（实时 + 历史）、输出读取、kill 与 owner 校验。
 *
 * 走真实 HTTP 与真实 shell 子进程；只有 provider 是测试替身（任务本身不调模型）。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHarness } from '@new-harness/base'
import type { Harness } from '@new-harness/base'
import type { ProviderFactory } from '@new-harness/llm'
import { readSessionEvents } from '@new-harness/session-persistence-jsonl'
import { createHarnessApi } from '../src/index.ts'
import type { HarnessApiOptions, JobKillPayload, JobOutputPayload, JobsPayload } from '../src/index.ts'

/** 固定回复的 provider：任务 API 不经过模型。 */
const factory: ProviderFactory = () => ({
  async *stream() {
    yield { type: 'text-delta', text: 'ok' }
    yield { type: 'done', finishReason: 'stop' }
  },
})

/**
 * 建一个临时 harness 与 API server。
 * @param extra - 额外 API 选项。
 * @param sessionId - 要恢复的会话 id。
 * @param dirs - 复用的目录。
 * @returns 地址、harness、目录与关闭函数。
 */
async function boot(
  extra: Partial<HarnessApiOptions> = {},
  sessionId?: string,
  dirs?: { cwd: string; home: string },
): Promise<{
  url: string
  harness: Harness
  cwd: string
  home: string
  close: () => Promise<void>
}> {
  const cwd = dirs?.cwd ?? await mkdtemp(join(tmpdir(), 'harness-jobs-api-cwd-'))
  const home = dirs?.home ?? await mkdtemp(join(tmpdir(), 'harness-jobs-api-home-'))
  const harness: Harness = await createHarness({
    cwd,
    home,
    llmFactory: factory,
    approve: async () => true,
    ...(sessionId === undefined ? {} : { sessionId }),
  })
  const api = createHarnessApi({ harness, ...extra })
  const server: Server = createServer((request, response) => { void api.handle(request, response) })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  return {
    url: `http://127.0.0.1:${port}`,
    harness,
    cwd,
    home,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await harness.dispose()
    },
  }
}

/**
 * 通过工具启动一个真实 shell 任务。
 * @param harness - 目标 harness。
 * @param command - 命令。
 * @returns 任务 id。
 */
async function startJob(harness: Harness, command: string): Promise<string> {
  const execution = await harness.ctx.tools.execute([
    { callId: 'start-1', name: 'job_start', arguments: JSON.stringify({ command }) },
  ], { agent: harness.agent.agent })
  const result = execution.results[0]!
  assert.equal(result.isError, false, result.content)
  return (JSON.parse(result.content) as { id: string }).id
}

/**
 * 读任务列表。
 * @param url - API 根地址。
 * @param sessionId - 可选 x-session-id。
 * @returns 载荷。
 */
async function listJobs(url: string, sessionId?: string): Promise<JobsPayload> {
  const response = await fetch(`${url}/api/jobs`, {
    ...(sessionId === undefined ? {} : { headers: { 'x-session-id': sessionId } }),
  })
  assert.equal(response.status, 200)
  return await response.json() as JobsPayload
}

/**
 * 轮询任务行直到结算（或超时）。
 * @param url - API 根地址。
 * @param id - 任务 id。
 * @param sessionId - 可选 x-session-id。
 * @returns 最终任务行。
 */
async function waitSettled(url: string, id: string, sessionId?: string) {
  for (let attempt = 0; attempt < 150; attempt += 1) {
    const payload = await listJobs(url, sessionId)
    const row = payload.jobs.find((job) => job.id === id)
    if (row !== undefined && row.status !== 'running' && row.status !== 'stopping') return row
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(`job "${id}" did not settle`)
}

test('1) 列表、输出读取与 kill 走真实 shell 任务', async () => {
  const host = await boot()
  try {
    const finished = await startJob(
      host.harness,
      'node -e "console.log(\'one\'); setTimeout(() => console.log(\'two\'), 100)"',
    )
    const running = await listJobs(host.url)
    assert.equal(running.available, true)
    const row = running.jobs.find((job) => job.id === finished)
    assert.equal(row?.kind, 'shell')
    assert.equal(row?.live, true)
    assert.equal(row?.owner, host.harness.sessionId)

    const settled = await waitSettled(host.url, finished)
    assert.equal(settled.status, 'completed')
    assert.equal(settled.exitCode, 0)

    // 人类观察路径：按偏移读保留输出，不消耗模型游标。
    const output = await (await fetch(`${host.url}/api/jobs/${finished}/output?offset=0`)).json() as JobOutputPayload
    assert.equal(output.live, true)
    assert.equal(output.unavailable, undefined)
    assert.match(output.output, /one/)
    assert.equal(output.from, 0)
    assert.equal(output.nextOffset, output.outputBytes)

    // 再读一次同样从 0 开始：观察不消耗游标。
    const again = await (await fetch(`${host.url}/api/jobs/${finished}/output?offset=0`)).json() as JobOutputPayload
    assert.match(again.output, /two/)

    // kill 一个真正运行中的任务。
    const doomed = await startJob(host.harness, 'node -e "setInterval(() => {}, 1000); setTimeout(() => process.exit(0), 15000)"')
    const killed = await fetch(`${host.url}/api/jobs/${doomed}/kill`, {
      method: 'POST',
      headers: { 'x-session-id': host.harness.sessionId },
    })
    assert.equal(killed.status, 200)
    const killBody = await killed.json() as JobKillPayload
    assert.equal(killBody.outcome, 'requested')
    assert.equal(killBody.job.status, 'killed')
    assert.match(killBody.job.detail ?? '', /cancelled by the user/)

    // 未知 id / 非法 offset 的真实错误。
    assert.equal((await fetch(`${host.url}/api/jobs/unknown-id/output`)).status, 404)
    assert.equal((await fetch(`${host.url}/api/jobs/${finished}/output?offset=-1`)).status, 400)
    assert.equal((await fetch(`${host.url}/api/jobs/unknown-id/kill`, { method: 'POST' })).status, 404)
  } finally {
    await host.close()
  }
})

test('2) owner 隔离：A 的任务对 B 不可见、不可读、不可停', async () => {
  const home = await mkdtemp(join(tmpdir(), 'harness-jobs-owner-home-'))
  const cwd = await mkdtemp(join(tmpdir(), 'harness-jobs-owner-cwd-'))
  const a = await boot({}, undefined, { cwd, home })
  const b = await boot({}, undefined, { cwd, home })
  try {
    const jobId = await startJob(a.harness, 'node -e "setInterval(() => {}, 1000); setTimeout(() => process.exit(0), 15000)"')
    const apiOptions: Partial<HarnessApiOptions> = {
      harness: () => a.harness,
      harnessFor: (sessionId) => sessionId === a.harness.sessionId
        ? a.harness
        : sessionId === b.harness.sessionId ? b.harness : undefined,
    }
    const api = createHarnessApi({ ...apiOptions, harness: a.harness })
    const server: Server = createServer((request, response) => { void api.handle(request, response) })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const address = server.address()
    const port = typeof address === 'object' && address !== null ? address.port : 0
    const url = `http://127.0.0.1:${port}`
    try {
      const forA = await listJobs(url, a.harness.sessionId)
      assert.equal(forA.jobs.some((job) => job.id === jobId), true)
      const forB = await listJobs(url, b.harness.sessionId)
      assert.equal(forB.jobs.some((job) => job.id === jobId), false)

      // B 读不到 A 的输出，也停不了 A 的任务。
      const readB = await fetch(`${url}/api/jobs/${jobId}/output`, {
        headers: { 'x-session-id': b.harness.sessionId },
      })
      assert.equal(readB.status, 404)
      const killB = await fetch(`${url}/api/jobs/${jobId}/kill`, {
        method: 'POST',
        headers: { 'x-session-id': b.harness.sessionId },
      })
      assert.equal(killB.status, 404)

      // A 自己能停。
      const killA = await fetch(`${url}/api/jobs/${jobId}/kill`, {
        method: 'POST',
        headers: { 'x-session-id': a.harness.sessionId },
      })
      assert.equal(killA.status, 200)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  } finally {
    await a.close()
    await b.close()
  }
})

test('3) resume 后历史任务可读、没有输出、不能再 kill，也不重跑', async () => {
  const first = await boot()
  const sessionId = first.harness.sessionId
  const jobId = await startJob(first.harness, 'node -e "console.log(\'history\')"')
  const settled = await waitSettled(first.url, jobId)
  assert.equal(settled.status, 'completed')
  const { cwd, home } = first
  await first.close()

  // 日志里两条生命周期事件都在，且不会触发重放。
  const events = await readSessionEvents(home, sessionId)
  assert.equal(events.some((event) => event.type === 'job/start' && (event.data as { id: string }).id === jobId), true)
  assert.equal(events.some((event) => event.type === 'job/end' && (event.data as { id: string }).id === jobId), true)

  const resumed = await boot({}, sessionId, { cwd, home })
  try {
    const payload = await listJobs(resumed.url)
    assert.equal(payload.available, true)
    const row = payload.jobs.find((job) => job.id === jobId)
    assert.ok(row, 'resume 后应列出历史任务')
    assert.equal(row.live, false)
    assert.equal(row.status, 'completed')
    assert.equal(row.exitCode, 0)
    assert.equal(row.endedAt !== undefined, true)
    // 没有新的运行实例：列表里仍然只有这一条历史任务。
    assert.equal(payload.jobs.filter((job) => job.id === jobId).length, 1)

    const output = await (await fetch(`${resumed.url}/api/jobs/${jobId}/output`)).json() as JobOutputPayload
    assert.equal(output.live, false)
    assert.equal(output.unavailable, true)
    assert.equal(output.output, '')
    assert.match(output.reason ?? '', /only in memory/)

    const kill = await fetch(`${resumed.url}/api/jobs/${jobId}/kill`, { method: 'POST' })
    assert.equal(kill.status, 409)
  } finally {
    await resumed.close()
  }
})
