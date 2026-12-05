/**
 * 持久任务的 HTTP 契约：
 *
 * - `POST /api/tasks` 建 pending；`GET /api/tasks` 列出；
 * - `POST /api/tasks/:id/start|retry|cancel` 推进生命周期，非法转换 409，未知 404；
 * - 重启（同一 home 的新 harness）后 running → interrupted，不自动执行；
 * - 缺字段的 body 400。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHarness } from '@new-harness/base'
import type { Harness } from '@new-harness/base'
import { createHarnessApi } from '../src/index.ts'

/** 一个跑着 API 的 harness。 */
interface Host {
  /** API 根地址。 */
  readonly url: string
  /** 当前 harness。 */
  readonly harness: Harness
  /** 释放 server 与 harness。 */
  readonly close: () => Promise<void>
}

/**
 * 在同一个 cwd/home 上起 harness 与 API。
 * @param dirs - 已存在的 cwd/home；省略时新建。
 * @returns 测试宿主。
 */
async function boot(dirs?: { readonly cwd: string; readonly home: string; readonly sessionId?: string }): Promise<Host> {
  const cwd = dirs?.cwd ?? await mkdtemp(join(tmpdir(), 'tasks-api-cwd-'))
  const home = dirs?.home ?? await mkdtemp(join(tmpdir(), 'tasks-api-home-'))
  const harness = await createHarness({
    cwd,
    home,
    ...(dirs?.sessionId === undefined ? {} : { sessionId: dirs.sessionId }),
  })
  const api = createHarnessApi({ harness })
  const server: Server = createServer((request, response) => { void api.handle(request, response) })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  return {
    url: `http://127.0.0.1:${port}`,
    harness,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await harness.dispose()
    },
  }
}

/**
 * 发一个 JSON POST。
 * @param url - 完整 URL。
 * @param body - 请求体；省略时不带 body。
 * @returns 状态码与响应。
 */
async function post(url: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const response = await fetch(url, {
    method: 'POST',
    ...(body === undefined ? {} : {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  })
  return { status: response.status, json: await response.json() as Record<string, unknown> }
}

/**
 * 等任务到达终态。
 * @param url - API 根地址。
 * @param id - 任务 id。
 * @returns 任务行。
 */
async function waitSettled(url: string, id: string): Promise<Record<string, unknown>> {
  const deadline = Date.now() + 10_000
  for (;;) {
    const payload = await (await fetch(`${url}/api/tasks`)).json() as {
      tasks: Array<Record<string, unknown>>
    }
    const task = payload.tasks.find((entry) => entry.id === id)
    if (task !== undefined && task.status !== 'running' && task.status !== 'pending') return task
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${id}`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

/** 立刻成功的 shell 指令。 */
const SUCCESS = 'node -e "process.stdout.write(\'api-task-done\')"'

/** 跑很久、等取消的指令。 */
const LONG = 'node -e "setTimeout(() => {}, 60000)"'

test('1) 创建/列出/启动/完成；非法转换与未知 id', async () => {
  const host = await boot()
  try {
    const empty = await (await fetch(`${host.url}/api/tasks`)).json() as Record<string, unknown>
    assert.equal(empty.schemaVersion, 1)
    assert.equal(empty.available, true)
    assert.deepEqual(empty.tasks, [])

    const created = await post(`${host.url}/api/tasks`, { title: 'api task', instruction: SUCCESS })
    assert.equal(created.status, 200)
    const task = created.json.task as Record<string, unknown>
    assert.equal(task.status, 'pending')
    assert.equal(task.attempts, 0)
    const id = String(task.id)

    const list = await (await fetch(`${host.url}/api/tasks`)).json() as {
      tasks: Array<Record<string, unknown>>
    }
    assert.equal(list.tasks.length, 1)

    // pending 不能 retry / cancel 后可 start。
    assert.equal((await post(`${host.url}/api/tasks/${id}/retry`)).status, 409)
    assert.equal((await post(`${host.url}/api/tasks/${id}/start`)).status, 200)
    assert.equal((await post(`${host.url}/api/tasks/${id}/start`)).status, 409)
    const settled = await waitSettled(host.url, id)
    assert.equal(settled.status, 'completed')
    assert.match(String(settled.result), /api-task-done/)
    assert.equal((await post(`${host.url}/api/tasks/${id}/cancel`)).status, 409)
    assert.equal((await post(`${host.url}/api/tasks/nope/start`)).status, 404)

    assert.equal((await post(`${host.url}/api/tasks`, { title: 'x' })).status, 400)
  } finally {
    await host.close()
  }
})

test('2) 失败 → retry 产生新 attempt；取消 pending', async () => {
  const host = await boot()
  try {
    const failedCreate = await post(`${host.url}/api/tasks`, {
      title: 'failing',
      instruction: 'node -e "process.exit(2)"',
    })
    const failedId = String((failedCreate.json.task as Record<string, unknown>).id)
    const started = await post(`${host.url}/api/tasks/${failedId}/start`)
    assert.equal(started.status, 200)
    const failed = await waitSettled(host.url, failedId)
    assert.equal(failed.status, 'failed')

    const retried = await post(`${host.url}/api/tasks/${failedId}/retry`)
    assert.equal(retried.status, 200)
    const retryTask = retried.json.task as Record<string, unknown>
    assert.equal(retryTask.attempts, 2)
    assert.equal((retryTask.history as Array<Record<string, unknown>>).length, 2)
    // 重试还是失败：等它结算，避免影响后续用例的 job 计数。
    const settled = await waitSettled(host.url, failedId)
    assert.equal(settled.status, 'failed')

    const pendingCreate = await post(`${host.url}/api/tasks`, { title: 'pending', instruction: SUCCESS })
    const pendingId = String((pendingCreate.json.task as Record<string, unknown>).id)
    const cancelled = await post(`${host.url}/api/tasks/${pendingId}/cancel`)
    assert.equal(cancelled.status, 200)
    assert.equal((cancelled.json.task as Record<string, unknown>).status, 'cancelled')
    assert.equal((await post(`${host.url}/api/tasks/${pendingId}/start`)).status, 409)
  } finally {
    await host.close()
  }
})

test('3) 重启：running 变 interrupted，不自动执行；retry 才是显式重启', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'tasks-api-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'tasks-api-home-'))
  const first = await boot({ cwd, home, sessionId: 'task-restart-session' })
  let id = ''
  try {
    const created = await post(`${first.url}/api/tasks`, { title: 'long', instruction: LONG })
    id = String((created.json.task as Record<string, unknown>).id)
    assert.equal((await post(`${first.url}/api/tasks/${id}/start`)).status, 200)
    // 确认 running 后直接释放 harness，模拟进程退出。
    const list = await (await fetch(`${first.url}/api/tasks`)).json() as {
      tasks: Array<Record<string, unknown>>
    }
    assert.equal(list.tasks[0]?.status, 'running')
  } finally {
    await first.close()
  }

  const second = await boot({ cwd, home, sessionId: 'task-restart-session' })
  try {
    const list = await (await fetch(`${second.url}/api/tasks`)).json() as {
      tasks: Array<Record<string, unknown>>
    }
    const task = list.tasks[0]
    assert.equal(task?.id, id)
    assert.equal(task?.status, 'interrupted')
    assert.match(String(task?.error), /harness disposed|process restarted/)
    assert.equal(task?.attempts, 1)
    // 中断的任务不能直接 start，必须 retry。
    assert.equal((await post(`${second.url}/api/tasks/${id}/start`)).status, 409)
    const retried = await post(`${second.url}/api/tasks/${id}/retry`)
    assert.equal(retried.status, 200)
    assert.equal((retried.json.task as Record<string, unknown>).attempts, 2)
    assert.equal((await post(`${second.url}/api/tasks/${id}/cancel`)).status, 200)
  } finally {
    await second.close()
    await rm(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})
