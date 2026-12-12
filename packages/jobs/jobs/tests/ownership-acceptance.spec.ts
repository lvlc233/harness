/**
 * 后台任务验收（服务层）：job/start 与 job/end 写入 owner 会话记录、owner 围栏、
 * 输出环与模型游标、以及“重启后只剩历史、绝不重放”的恢复语义。
 *
 * 全部用真实 shell 子进程与真实临时目录；断言只看 record 事件、服务投影、
 * 真实输出字节和真实文件内容，不看模型回复文本。
 */
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createHarness } from '@new-harness/base'
import type { Harness } from '@new-harness/base'
import type { JobsService } from '@new-harness/jobs'
import type { LlmProvider } from '@new-harness/llm'

type ScriptedStep = { tool?: { name: string; arguments: Record<string, unknown> }; text?: string }

type Workspace = { root: string; home: string; cwd: string }

type ToolResult = { content: string; isError?: boolean }

type JobStartData = { id: string; kind: string; label: string; startedAt: number; tool?: string }
type JobEndData = { id: string; status: 'completed' | 'killed' | 'failed'; exitCode?: number; endedAt: number; detail?: string }

/** 记录事件按类型取出 payload；record 的 data 是联合类型，这里按文档字段收窄。 */
function recordEvents<T>(events: readonly { seq: number; type: string; data: unknown }[], type: string): { seq: number; data: T }[] {
  return events.filter((event) => event.type === type).map((event) => ({ seq: event.seq, data: event.data as T }))
}

let callSeq = 0

/** 每个用例独立的工作区：home 与 cwd 分开，避免 .harness 之类的东西混进被测目录。 */
async function makeWorkspace(): Promise<Workspace> {
  const root = await mkdtemp(join(tmpdir(), 'jobs-acceptance-'))
  const home = join(root, 'home')
  const cwd = join(root, 'workspace')
  await mkdir(home)
  await mkdir(cwd)
  return { root, home, cwd }
}

/**
 * 打开默认组合的 harness：默认挂载的 job_* 工具与 ctx.jobs 都在这里。
 * provider 只按脚本吐事件；脚本里没有步骤时给一句普通文本结束该轮。
 */
async function openHarness(workspace: Workspace, script: ScriptedStep[], sessionId?: string): Promise<Harness> {
  return createHarness({
    cwd: workspace.cwd,
    home: workspace.home,
    route: { provider: 'stub', model: 'stub-1' },
    llmFactory: (): LlmProvider => ({
      async *stream() {
        const step = script.shift()
        if (step?.tool !== undefined) {
          callSeq += 1
          yield { type: 'tool-call', callId: `call-${callSeq}`, name: step.tool.name, arguments: JSON.stringify(step.tool.arguments) }
          yield { type: 'done', finishReason: 'tool-calls' }
          return
        }
        yield { type: 'text-delta', text: step?.text ?? 'ok' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }),
    approve: async () => true,
    sandbox: true,
    skills: false,
    mcp: false,
    lsp: false,
    plugins: false,
    subagents: false,
    team: false,
    schedule: false,
    feedback: false,
    goal: false,
    memory: false,
    sessionTools: false,
    ...(sessionId === undefined ? {} : { sessionId }),
  })
}

/** 跑一轮，让模型发一个工具调用，返回该轮写下的 tool/result 数据。 */
async function toolTurn(harness: Harness, script: ScriptedStep[], name: string, args: Record<string, unknown>): Promise<ToolResult[]> {
  script.push({ tool: { name, arguments: args } }, { text: 'ok' })
  const before = harness.record.seq
  harness.agent.send({ content: name })
  await harness.agent.whenIdle()
  return recordEvents<ToolResult>(harness.record.events().slice(before), 'tool/result').map((event) => event.data)
}

function jobsOf(harness: Harness): JobsService {
  const service = harness.ctx.get('jobs') as JobsService | undefined
  assert.ok(service !== undefined, '默认组合必须挂载 ctx.jobs')
  return service
}

function parseProjection(results: ToolResult[]): { id: string; status: string; owner?: string; outputBytes: number } {
  assert.equal(results.length, 1, '每轮只应有一个 tool/result')
  assert.equal(results[0].isError ?? false, false, `job_start 不应失败：${results[0].content}`)
  return JSON.parse(results[0].content) as { id: string; status: string; owner?: string; outputBytes: number }
}

test('job/start 与 job/end 写进 owner 会话记录，结算后投影与输出可读', async () => {
  const workspace = await makeWorkspace()
  const script: ScriptedStep[] = []
  const harness = await openHarness(workspace, script)
  try {
    const command = 'node -e "console.log(\'alpha\');setTimeout(()=>console.log(\'beta\'),150)"'
    const started = parseProjection(await toolTurn(harness, script, 'job_start', { command }))
    assert.match(started.id, /^shell-[0-9a-f]{16}$/)
    assert.equal(started.status, 'running')
    assert.equal(started.owner, harness.sessionId)

    const jobs = jobsOf(harness)
    const waited = await jobs.wait(started.id, harness.sessionId, 10_000)
    assert.equal(waited.timedOut, false, '150ms 的脚本必须在 10s 内结算')
    assert.equal(waited.job.status, 'completed')
    assert.equal(waited.job.exitCode, 0)

    // 记录里先有 start，结算后补上 end；两者都落在 owner 会话里。job/end 是
    // fire-and-forget 提交的，读之前先等串行队列排空。
    await harness.record.settled()
    const events = harness.record.events()
    const startEvents = recordEvents<JobStartData>(events, 'job/start')
    const endEvents = recordEvents<JobEndData>(events, 'job/end')
    assert.equal(startEvents.length, 1, '一个 job 只应写一条 job/start')
    assert.equal(endEvents.length, 1, '结算必须补一条 job/end')
    const startEvent = startEvents[0]
    const endEvent = endEvents[0]
    assert.equal(startEvent.data.id, started.id)
    assert.equal(startEvent.data.kind, 'shell')
    assert.equal(startEvent.data.label, command, 'job/start 的 label 记录真实命令行')
    assert.equal(startEvent.data.tool, 'job_start')
    assert.equal(endEvent.data.id, started.id)
    assert.equal(endEvent.data.status, 'completed')
    assert.equal(endEvent.data.exitCode, 0)
    assert.ok(startEvent.seq < endEvent.seq, 'job/end 必须排在 job/start 之后')

    // 人类读取（readAt）不推进模型游标；模型读取才推进。
    const humanRead = jobs.readAt(started.id, harness.sessionId, 0)
    assert.equal(humanRead.output, 'alpha\nbeta\n')
    assert.equal(humanRead.from, 0)
    assert.equal(humanRead.nextOffset, 11)
    assert.equal(humanRead.lostBytes, 0)

    const firstModelRead = jobs.read(started.id, harness.sessionId)
    assert.equal(firstModelRead.output, 'alpha\nbeta\n', '人读之后模型仍能读到全部输出')
    assert.equal(firstModelRead.nextOffset, 11)
    const secondModelRead = jobs.read(started.id, harness.sessionId)
    assert.equal(secondModelRead.output, '', '模型游标已到末尾，重复读取不重复给内容')

    const projection = jobs.get(started.id, harness.sessionId)
    assert.ok(projection !== undefined)
    assert.equal(projection.outputBytes, 11)
    assert.equal(projection.status, 'completed')
    assert.equal(projection.exitCode, 0)
    assert.equal(projection.retainedBytes, 11)
  } finally {
    await harness.dispose()
    await rm(workspace.root, { recursive: true, force: true })
  }
})

test('owner 围栏：另一个会话既看不到也读不到、更停不了这个任务', async () => {
  const workspace = await makeWorkspace()
  const script: ScriptedStep[] = []
  const harness = await openHarness(workspace, script)
  const foreign = 'session-00000000-000000'
  try {
    const command = 'node -e "setTimeout(()=>{},20000)"'
    const started = parseProjection(await toolTurn(harness, script, 'job_start', { command }))
    const jobs = jobsOf(harness)
    assert.notEqual(harness.sessionId, foreign, '用例需要两个不同的 owner')

    // 可见性：别人的 owner 过滤掉这个任务，但自己能看到。
    assert.deepEqual(jobs.list(foreign), [], '别的会话不应列出这个任务')
    assert.equal(jobs.get(started.id, foreign), undefined, 'get 对外不可见时返回 undefined')
    assert.equal(jobs.list(harness.sessionId).some((job) => job.id === started.id), true)

    // 读取与停止：不可见按“不存在”处理，不泄漏 id。
    assert.throws(() => jobs.readAt(started.id, foreign, 0), /unknown or not visible job/, '外会话 readAt 必须被拒绝')
    await assert.rejects(jobs.kill(started.id, foreign), /unknown or not visible job/, '外会话 kill 必须被拒绝')

    // 被拒绝之后任务仍在，owner 仍能读到 running 投影。
    const stillThere = jobs.get(started.id, harness.sessionId)
    assert.ok(stillThere !== undefined)
    assert.equal(stillThere.status, 'running')

    // 没有 owner 的任务对任何调用者开放（文档里的 unowned 分支）。
    const direct = await harness.ctx.tools.execute([
      { callId: 'direct-1', name: 'job_start', arguments: JSON.stringify({ command: 'node -e "console.log(42)"' }) },
    ])
    assert.equal(direct.results[0].isError, false, direct.results[0].content)
    const unownedId = (JSON.parse(direct.results[0].content) as { id: string }).id
    const foreignList = jobs.list(foreign)
    assert.deepEqual(foreignList.map((job) => job.id), [unownedId], '外会话只能看到无主任务')
    assert.equal(jobs.get(unownedId, foreign)?.owner, undefined, '无主任务没有 owner 字段')

    const settledOwn = await jobs.kill(started.id, harness.sessionId)
    assert.equal(settledOwn.status, 'killed')
    await jobs.wait(unownedId, harness.sessionId, 10_000)
  } finally {
    await harness.dispose()
    await rm(workspace.root, { recursive: true, force: true })
  }
})

test('输出环有上限：大量输出被截断并报告 lostBytes，结算不丢模型未读的字节', async () => {
  const workspace = await makeWorkspace()
  const script: ScriptedStep[] = []
  const harness = await openHarness(workspace, script)
  try {
    const command = 'node -e "process.stdout.write(\'x\'.repeat(300000))"'
    const started = parseProjection(await toolTurn(harness, script, 'job_start', { command }))
    const jobs = jobsOf(harness)
    const waited = await jobs.wait(started.id, harness.sessionId, 20_000)
    assert.equal(waited.timedOut, false)
    assert.equal(waited.job.status, 'completed')
    assert.equal(waited.job.outputBytes, 300_000, '环外仍记录真实总字节数')

    // 环只保留默认 256 KiB，前 37856 字节已被丢弃，并按绝对偏移报告。
    const humanRead = jobs.readAt(started.id, harness.sessionId, 0)
    assert.ok(humanRead.lostBytes > 0, `应有丢弃字节，实际 lostBytes=${humanRead.lostBytes}`)
    assert.ok(humanRead.from > 0, '环起点必须大于 0')
    assert.equal(humanRead.nextOffset, 300_000)
    assert.ok(humanRead.output.length > 0)
    assert.ok(humanRead.output.length <= 256 * 1024 + 4, `一次读取必须被环上限约束，实际 ${humanRead.output.length}`)
    assert.match(humanRead.output, /^x+$/, '截断后的输出仍是真实 stdout 内容')

    // 结算时还留着跑动期的上限；模型一次读完才收缩到结算上限。
    assert.ok(waited.job.retainedBytes > 16 * 1024, '模型未读的字节不能在结算时被丢掉')
    assert.ok(waited.job.retainedBytes <= 256 * 1024)

    const modelRead = jobs.read(started.id, harness.sessionId)
    assert.equal(modelRead.nextOffset, 300_000)
    assert.ok(modelRead.output.length > 0)
    const afterTerminalRead = jobs.get(started.id, harness.sessionId)
    assert.ok(afterTerminalRead !== undefined)
    assert.ok(afterTerminalRead.retainedBytes <= 16 * 1024, '终端读取后收缩到结算保留上限')
    assert.equal(afterTerminalRead.consumedBytes, 300_000)
  } finally {
    await harness.dispose()
    await rm(workspace.root, { recursive: true, force: true })
  }
})

test('恢复会话只恢复历史：任务不再存在进程内，也绝不重新执行', async () => {
  const workspace = await makeWorkspace()
  const script: ScriptedStep[] = []
  const harness = await openHarness(workspace, script)
  const counter = join(workspace.cwd, 'counter.txt')
  const command = 'node -e "require(\'node:fs\').appendFileSync(\'counter.txt\',\'x\')"'
  let startedId = ''
  try {
    const started = parseProjection(await toolTurn(harness, script, 'job_start', { command }))
    startedId = started.id
    const waited = await jobsOf(harness).wait(started.id, harness.sessionId, 10_000)
    assert.equal(waited.timedOut, false)
    assert.equal(waited.job.status, 'completed')
    assert.equal(await readFile(counter, 'utf8'), 'x', '命令必须真的执行过一次')
    const sessionId = harness.sessionId
    await harness.dispose()

    // 同一个 home/cwd 重新打开同一个会话：历史还在，进程内注册表是空的。
    const resumed = await openHarness(workspace, [], sessionId)
    try {
      assert.equal(resumed.sessionId, sessionId)
      const events = resumed.record.events()
      assert.equal(recordEvents<JobStartData>(events, 'job/start').length, 1, 'job/start 必须从记录里恢复')
      const ends = recordEvents<JobEndData>(events, 'job/end')
      assert.equal(ends.length, 1, 'job/end 必须从记录里恢复')
      assert.equal(ends[0].data.id, startedId)
      assert.equal(ends[0].data.status, 'completed')
      assert.equal(ends[0].data.exitCode, 0)

      const jobs = jobsOf(resumed)
      assert.deepEqual(jobs.list(resumed.sessionId), [], '进程内没有活任务，历史不冒充活任务')
      assert.equal(jobs.get(startedId, resumed.sessionId), undefined)
      assert.equal(await readFile(counter, 'utf8'), 'x', '恢复会话不得重新执行任务')
    } finally {
      await resumed.dispose()
    }
  } finally {
    await harness.dispose().catch(() => undefined)
    await rm(workspace.root, { recursive: true, force: true })
  }
})

test('job_output 只给未读内容、offset 重读不推进游标；job_kill 停掉任务并等待结算', async () => {
  const workspace = await makeWorkspace()
  const script: ScriptedStep[] = []
  const harness = await openHarness(workspace, script)
  try {
    const command = 'node -e "console.log(\'a\');setTimeout(()=>console.log(\'b\'),150)"'
    const started = parseProjection(await toolTurn(harness, script, 'job_start', { command }))
    await jobsOf(harness).wait(started.id, harness.sessionId, 10_000)

    const firstRead = await toolTurn(harness, script, 'job_output', { id: started.id })
    assert.equal(firstRead.length, 1)
    assert.equal(firstRead[0].isError ?? false, false, firstRead[0].content)
    const firstPayload = JSON.parse(firstRead[0].content) as { output: string; nextOffset: number; from: number }
    assert.equal(firstPayload.output, 'a\nb\n')
    assert.equal(firstPayload.from, 0)
    assert.equal(firstPayload.nextOffset, 4)

    const secondRead = await toolTurn(harness, script, 'job_output', { id: started.id })
    const secondPayload = JSON.parse(secondRead[0].content) as { output: string }
    assert.equal(secondPayload.output, '', '没有新字节时 job_output 返回空串')

    const offsetRead = await toolTurn(harness, script, 'job_output', { id: started.id, offset: 0 })
    const offsetPayload = JSON.parse(offsetRead[0].content) as { output: string; from: number }
    assert.equal(offsetPayload.output, 'a\nb\n', 'offset 读取重放保留的输出')
    assert.equal(offsetPayload.from, 0)

    const afterOffset = await toolTurn(harness, script, 'job_output', { id: started.id })
    const afterOffsetPayload = JSON.parse(afterOffset[0].content) as { output: string }
    assert.equal(afterOffsetPayload.output, '', '带 offset 的读取不得推进模型游标')

    // job_list 只列本会话可见的任务，且投影来自真实注册表。
    const listed = await toolTurn(harness, script, 'job_list', {})
    assert.equal(listed.length, 1)
    assert.equal(listed[0].isError ?? false, false, listed[0].content)
    assert.match(listed[0].content, new RegExp(started.id))
    assert.match(listed[0].content, /completed/)

    // job_kill 停一个真的还在跑的任务，并等到结算结果。
    const longStart = parseProjection(await toolTurn(harness, script, 'job_start', { command: 'node -e "setTimeout(()=>{},20000)"' }))
    const killed = await toolTurn(harness, script, 'job_kill', { id: longStart.id })
    assert.equal(killed.length, 1)
    assert.equal(killed[0].isError ?? false, false, killed[0].content)
    const killedPayload = JSON.parse(killed[0].content) as { id: string; status: string; detail?: string }
    assert.equal(killedPayload.id, longStart.id)
    assert.equal(killedPayload.status, 'killed')
    assert.match(killedPayload.detail ?? '', /cancelled/, 'kill 的原因要写进 detail')
    const settled = jobsOf(harness).get(longStart.id, harness.sessionId)
    assert.ok(settled !== undefined)
    assert.equal(settled.status, 'killed')
    assert.equal(settled.exitCode, 1)
  } finally {
    await harness.dispose()
    await rm(workspace.root, { recursive: true, force: true })
  }
})
