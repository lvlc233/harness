import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import { startWebHost } from '@new-harness/web'
import type { ProviderFactory } from '@new-harness/llm'
import { withJudgeStub } from './judge-stub.ts'

// 根 tsc 不编译 Studio 的 JSX；通过动态模块名直接渲染真正的任务面板。
const panelModule = '../../studio/src/surfaces/content/tasks.tsx'
const storeModule = '@new-harness/client-ui-core/store'

test('Studio open job output follows live bytes, stops when hidden, resumes by offset, and stops after terminal read', { timeout: 30_000 }, async () => {
  const rootDirectory = await mkdtemp(join(tmpdir(), 'web-jobs-ui-'))
  const cwd = join(rootDirectory, 'workspace')
  const home = join(rootDirectory, 'home')
  const dist = join(rootDirectory, 'dist')
  await Promise.all([mkdir(cwd), mkdir(home), mkdir(dist)])
  await writeFile(join(dist, 'index.html'), '<!doctype html><div id="root"></div>')
  const previousDist = process.env.HARNESS_DIST
  process.env.HARNESS_DIST = dist
  const command = "node -e \"console.log('alpha');const fs=require('node:fs');let n=0;const t=setInterval(()=>{if(n===0&&fs.existsSync('release-beta')){n++;console.log('beta')}if(n===1&&fs.existsSync('release-gamma')){console.log('gamma');clearInterval(t)}},25)\""
  let started = false
  const llmFactory: ProviderFactory = withJudgeStub(() => ({
    async *stream() {
      if (!started) {
        started = true
        yield { type: 'tool-call', callId: 'job-ui', name: 'job_start', arguments: JSON.stringify({ command }) }
        yield { type: 'done', finishReason: 'tool-calls' }
      } else {
        yield { type: 'text-delta', text: 'started' }
        yield { type: 'done', finishReason: 'stop' }
      }
    },
  }))
  const host = await startWebHost({ port: 0, home, cwd, llmFactory, approve: async () => true })
  const sessionId = host.sessionId
  const rawFetch = globalThis.fetch
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: host.url, pretendToBeVisual: true })
  const globals = globalThis as unknown as Record<string, unknown>
  const browser = dom.window as unknown as Record<string, unknown>
  const names = ['window', 'document', 'navigator', 'location', 'localStorage', 'HTMLElement', 'Element', 'Node', 'Event', 'MouseEvent', 'MutationObserver', 'React', 'IS_REACT_ACT_ENVIRONMENT']
  const descriptors = names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
  const outputReads: number[] = []
  const react = await import('react')
  const { createRoot } = await import('react-dom/client')
  let root: ReturnType<typeof createRoot> | undefined
  try {
    const response = await rawFetch(host.url + '/api/chat', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'start the controlled test job' }),
    })
    assert.equal(response.status, 200)
    const events = await response.text()
    assert.match(events, /job-ui/)
    const list = await (await rawFetch(host.url + '/api/jobs')).json() as { jobs: Array<{ id: string; status: string }> }
    assert.equal(list.jobs.length, 1, events)
    assert.equal(list.jobs[0]!.status, 'running')
    for (const name of names) {
      const value = name === 'React' ? react : name === 'IS_REACT_ACT_ENVIRONMENT' ? true : name === 'window' ? dom.window : browser[name]
      Object.defineProperty(globalThis, name, { configurable: true, writable: true, value })
    }
    // 请求只转向本测试的真正 WebHost，不伪造输出或状态；记录观察偏移。
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const target = typeof input === 'string' ? new URL(input, host.url) : input
      if (target instanceof URL && target.pathname.endsWith('/output')) {
        outputReads.push(Number(target.searchParams.get('offset')))
      }
      return rawFetch(target, init)
    }) as typeof fetch
    const { TasksSurface } = await import(panelModule) as { TasksSurface: () => import('react').ReactNode }
    const { useUIStore } = await import(storeModule) as { useUIStore: { setState: (state: { activeSessionId: string }) => void } }
    useUIStore.setState({ activeSessionId: sessionId })
    const container = dom.window.document.getElementById('root')!
    root = createRoot(container)
    const text = () => container.querySelector('.sf-pre-output')?.textContent ?? ''
    const button = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)
    const waitFor = async (condition: () => unknown, label: string, timeout = 6500) => {
      const deadline = Date.now() + timeout
      while (Date.now() < deadline) {
        await react.act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)) })
        if (condition()) return
      }
      assert.fail(label + ': ' + container.textContent)
    }
    await react.act(async () => root!.render(react.createElement(TasksSurface)))
    await waitFor(() => button('查看输出'), 'job row must be present')
    await react.act(async () => button('查看输出')!.click())
    await waitFor(() => text().includes('alpha'), 'first output must appear')
    assert.deepEqual(outputReads, [0])
    // 切换宿主当前会话，但 Studio 仍停留在原会话。轮询必须带原会话 id。
    const other = await rawFetch(host.url + '/api/session', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    })
    assert.equal(other.status, 200)
    assert.notEqual((await other.json() as { sessionId: string }).sessionId, sessionId)
    await writeFile(join(cwd, 'release-beta'), '')
    await waitFor(() => text().includes('beta'), 'late output must appear without manual refresh')
    assert.equal(text(), 'alpha\nbeta\n')
    assert.ok(outputReads.some((offset) => offset === Buffer.byteLength('alpha\n')))
    await react.act(async () => button('收起输出')!.click())
    const beforeHidden = outputReads.length
    await writeFile(join(cwd, 'release-gamma'), '')
    await react.act(async () => { await new Promise((resolve) => setTimeout(resolve, 2200)) })
    assert.equal(outputReads.length, beforeHidden)
    await waitFor(() => button('查看输出'), 'collapsed row remains visible')
    await react.act(async () => button('查看输出')!.click())
    await waitFor(() => text().includes('gamma'), 'reopened output must include final chunk')
    assert.equal(text(), 'alpha\nbeta\ngamma\n')
    assert.equal(outputReads[beforeHidden], Buffer.byteLength('alpha\nbeta\n'))
    const afterTerminal = outputReads.length
    await react.act(async () => { await new Promise((resolve) => setTimeout(resolve, 2200)) })
    assert.equal(outputReads.length, afterTerminal, 'terminal reads must stop polling')
  } finally {
    if (root !== undefined) await react.act(async () => root!.unmount())
    globalThis.fetch = rawFetch
    for (const [name, descriptor] of descriptors) {
      if (descriptor === undefined) delete globals[name]
      else Object.defineProperty(globalThis, name, descriptor)
    }
    dom.window.close()
    await writeFile(join(cwd, 'release-beta'), '')
    await writeFile(join(cwd, 'release-gamma'), '')
    // 回归失败也先让测试作业收尾，避免关闭宿主后才运行其持久化回调。
    const deadline = Date.now() + 3000
    while (Date.now() < deadline) {
      const status = await rawFetch(host.url + '/api/jobs', { headers: { 'x-session-id': sessionId } })
      if (!status.ok) break
      const { jobs } = await status.json() as { jobs: Array<{ status: string }> }
      if (!jobs.some((job) => job.status === 'running' || job.status === 'stopping')) break
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    await host.close()
    if (previousDist === undefined) delete process.env.HARNESS_DIST
    else process.env.HARNESS_DIST = previousDist
    await rm(rootDirectory, { recursive: true, force: true })
  }
})
