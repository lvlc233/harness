/**
 * CLI `tasks` 命令契约：
 *
 * - 参数解析（列表/单任务/--session/--json/未知选项）；
 * - 读 `<home>/tasks/tasks.jsonl`：列表、单任务详情、JSON；
 * - 没有 journal 与未知 id 的稳定输出。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from '../src/args.ts'

/** 子进程结果。 */
interface ProcessResult {
  readonly code: number | null
  readonly stdout: string
  readonly stderr: string
}

/**
 * 跑一个 node 子进程。
 * @param args - 参数。
 * @param cwd - 工作目录。
 * @returns 退出码与输出。
 */
function runNode(args: readonly string[], cwd: string): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...args], { cwd })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk })
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk })
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, stdout, stderr }))
  })
}

/**
 * 写一份含 created/started/finished 的 journal。
 * @param home - harness home。
 */
async function writeJournal(home: string): Promise<void> {
  await mkdir(join(home, 'tasks'), { recursive: true })
  const base = {
    id: 'task-1-abc',
    kind: 'shell',
    title: 'say done',
    instruction: 'echo done',
    status: 'pending',
    attempts: 0,
    history: [] as unknown[],
    owner: 's1',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
  }
  const started = {
    ...base,
    status: 'running',
    attempts: 1,
    jobId: 'shell-1',
    history: [{ attempt: 1, status: 'running', jobId: 'shell-1', startedAt: 1_700_000_001_000 }],
    updatedAt: 1_700_000_001_000,
  }
  const finished = {
    ...started,
    status: 'completed',
    result: 'done',
    history: [{
      attempt: 1,
      status: 'completed',
      jobId: 'shell-1',
      startedAt: 1_700_000_001_000,
      endedAt: 1_700_000_002_000,
      result: 'done',
    }],
    updatedAt: 1_700_000_002_000,
  }
  const lines = [
    { type: 'task/created', at: base.createdAt, task: base },
    { type: 'task/started', at: started.updatedAt, task: started },
    { type: 'task/finished', at: finished.updatedAt, task: finished },
  ].map((entry) => JSON.stringify(entry))
  await writeFile(join(home, 'tasks', 'tasks.jsonl'), `${lines.join('\n')}\n`, 'utf8')
}

test('1) tasks 参数解析', () => {
  const list = parseArgs(['tasks'])
  assert.ok('command' in list)
  assert.equal(list.command, 'tasks')
  assert.equal('id' in list ? list.id : undefined, undefined)

  const one = parseArgs(['tasks', 'task-1-abc', '--session', 's1', '--json'])
  assert.ok('command' in one)
  assert.equal(one.command, 'tasks')
  assert.deepEqual(
    { id: 'id' in one ? one.id : undefined, session: 'sessionId' in one ? one.sessionId : undefined, json: 'json' in one ? one.json : undefined },
    { id: 'task-1-abc', session: 's1', json: true },
  )
  assert.throws(() => parseArgs(['tasks', '--nope']), /unknown option "--nope" for tasks/)
  assert.throws(() => parseArgs(['tasks', 'a', 'b']), /unexpected argument "b"/)
})

test('2) tasks 列表、单任务详情与 JSON', async () => {
  const home = await mkdtemp(join(tmpdir(), 'cli-tasks-'))
  const repository = fileURLToPath(new URL('../../../', import.meta.url))
  const cli = fileURLToPath(new URL('../src/bin.ts', import.meta.url))
  try {
    await writeJournal(home)
    const list = await runNode(['--import', 'tsx', cli, 'tasks', '--home', home], repository)
    assert.equal(list.code, 0, list.stderr)
    assert.match(list.stdout, /^tasks {2}.*tasks\.jsonl {2}count=1$/m)
    assert.match(list.stdout, /task-1-abc {2}completed {2}kind=shell {2}attempts=1/)

    const one = await runNode(['--import', 'tsx', cli, 'tasks', 'task-1-abc', '--home', home], repository)
    assert.equal(one.code, 0, one.stderr)
    assert.match(one.stdout, /^task task-1-abc$/m)
    assert.match(one.stdout, /status {7}completed/)
    assert.match(one.stdout, /instruction {2}echo done/)
    assert.match(one.stdout, /#1 {2}completed {2}job=shell-1/)

    const json = await runNode(['--import', 'tsx', cli, 'tasks', '--home', home, '--json'], repository)
    assert.equal(json.code, 0, json.stderr)
    const parsed = JSON.parse(json.stdout) as Array<{ id: string; status: string }>
    assert.deepEqual(parsed.map((task) => `${task.id}:${task.status}`), ['task-1-abc:completed'])

    // 未知 id 退出 1；没有 journal 时稳定说明。
    const missing = await runNode(['--import', 'tsx', cli, 'tasks', 'nope', '--home', home], repository)
    assert.equal(missing.code, 1)
    assert.match(missing.stdout, /no task "nope"/)
    const emptyHome = await mkdtemp(join(tmpdir(), 'cli-tasks-empty-'))
    const empty = await runNode(['--import', 'tsx', cli, 'tasks', '--home', emptyHome], repository)
    assert.equal(empty.code, 0, empty.stderr)
    assert.match(empty.stdout, /^no tasks in .*tasks\.jsonl$/m)
    await rm(emptyHome, { recursive: true, force: true })
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
