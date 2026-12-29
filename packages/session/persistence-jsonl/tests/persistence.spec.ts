/**
 * JSONL 持久化的契约测试：写入、恢复、保留 seq/time、最新会话、尾行损坏。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { appendFile, chmod, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from 'cordis'
import RecordStore from '@new-harness/record'
import { brandString } from '@new-harness/brand'
import type { RecordId } from '@new-harness/record'
import SessionPersistence, {
  forkSession,
  listSessions,
  readSessionEvents,
  readSessionMeta,
  SESSION_FORMAT_VERSION,
  SessionCommitError,
  SessionWriteConflictError,
} from '../src/index.ts'

/**
 * 建一个临时 home 与挂载了 records + persistence 的 context。
 * @returns context、persistence 与 home。
 */
async function boot(existingHome?: string) {
  const home = existingHome ?? await mkdtemp(join(tmpdir(), 'harness-persist-'))
  const ctx = new Context()
  await ctx.use(RecordStore)
  const persistence = new SessionPersistence(ctx, { home })
  return { ctx, persistence, home }
}

test('1) 写入后在新的 context 里恢复，消息与 seq 一致', async () => {
  const first = await boot()
  const opened = await first.persistence.open()
  assert.equal(opened.created, true)
  await opened.record.append('user/message', { content: 'hello' })
  await opened.record.append('assistant/message', { content: 'hi' })
  const before = opened.record.deriveMessages()
  await first.persistence.flush()
  await first.ctx.fiber.dispose()

  const second = await boot(first.home)
  const restored = await second.persistence.open(opened.sessionId)
  assert.equal(restored.created, false)
  assert.deepEqual(restored.record.deriveMessages(), before)
  assert.equal(restored.record.seq, 2)
  assert.equal(restored.record.events()[0]?.seq, 0)
  await second.ctx.fiber.dispose()
})

test('2) latest 与 list 按修改时间排序', async () => {
  const { ctx, persistence } = await boot()
  const older = await persistence.open('older')
  await older.record.append('user/message', { content: 'a' })
  await persistence.flush()
  await new Promise((resolve) => setTimeout(resolve, 5))
  const newer = await persistence.open('newer')
  await newer.record.append('user/message', { content: 'b' })
  await persistence.flush()

  assert.equal(await persistence.latest(), 'newer')
  assert.deepEqual(await persistence.list(), ['newer', 'older'])
  await ctx.fiber.dispose()
})

test('3) 文件末尾的半行被忽略，前面的 event 仍可恢复，且半行会被截掉', async () => {
  const first = await boot()
  const opened = await first.persistence.open('crash')
  await opened.record.append('user/message', { content: 'kept' })
  await first.persistence.flush()
  await first.ctx.fiber.dispose()
  await appendFile(join(first.home, 'sessions', 'crash.jsonl'), '{"seq":1,"type":"assistant/message"', 'utf8')

  const second = await boot(first.home)
  const restored = await second.persistence.open('crash')
  assert.equal(restored.record.seq, 1)
  assert.deepEqual(restored.record.deriveMessages(), [{ role: 'user', content: 'kept' }])
  await restored.record.append('user/message', { content: 'after' })
  await second.persistence.flush()
  await second.ctx.fiber.dispose()

  // 旧实现只忽略半行、不截断文件；追加后半行到了中间，第三次 open 必报 corrupt。
  const third = await boot(first.home)
  const reopened = await third.persistence.open('crash')
  assert.equal(reopened.record.seq, 2)
  assert.deepEqual(reopened.record.deriveMessages(), [
    { role: 'user', content: 'kept' },
    { role: 'user', content: 'after' },
  ])
  await third.ctx.fiber.dispose()
})

test('4) 写入的每行都是完整 JSON，header 带 record id', async () => {
  const { ctx, persistence, home } = await boot()
  const opened = await persistence.open('s1')
  await opened.record.append('user/message', { content: 'x' })
  await persistence.flush()
  const text = await readFile(join(home, 'sessions', 's1.jsonl'), 'utf8')
  const lines = text.trim().split('\n')
  assert.equal(lines.length, 2)
  const header = JSON.parse(lines[0]!)
  assert.equal(header.format, 'new-harness.session')
  assert.equal(header.recordId, 's1')
  assert.equal(header.version, 3)
  assert.equal(typeof header.session.createdAt, 'number')
  const event = JSON.parse(lines[1]!)
  assert.equal(event.type, 'user/message')
  assert.equal(event.data.content, 'x')
  assert.ok(brandString<RecordId>(opened.sessionId).length > 0)
  await ctx.fiber.dispose()
})

test('5) listSessions 按时间倒序并带首条用户消息预览', async () => {
  const { ctx, persistence, home } = await boot()
  const older = await persistence.open('older')
  await older.record.append('user/message', { content: 'older question' })
  await persistence.flush()
  await new Promise((resolve) => setTimeout(resolve, 5))
  const newer = await persistence.open('newer')
  await newer.record.append('user/message', { content: 'newer question with\nnewline' })
  await persistence.flush()

  const sessions = await listSessions(home)
  assert.deepEqual(sessions.map((session) => session.id), ['newer', 'older'])
  assert.equal(sessions[0]?.preview, 'newer question with newline')
  assert.equal(sessions[1]?.preview, 'older question')
  assert.equal(sessions[0]?.hasMessages, true)
  assert.equal(sessions[1]?.hasMessages, true)
  await persistence.open('empty')
  await persistence.flush()
  assert.equal((await listSessions(home)).find((session) => session.id === 'empty')?.hasMessages, false)
  await ctx.fiber.dispose()
})
test('6) setTitle 写进会话 header，列表使用该标题', async () => {
  const { ctx, persistence, home } = await boot()
  const opened = await persistence.open('titled')
  await opened.record.append('user/message', { content: 'question' })
  await persistence.setTitle('titled', 'My Session')
  await persistence.flush()

  const sessions = await listSessions(home)
  assert.equal(sessions[0]?.id, 'titled')
  assert.equal(sessions[0]?.title, 'My Session')
  assert.equal(sessions[0]?.preview, 'question')
  await ctx.fiber.dispose()
})
test('7) fork 复制到轮次边界并写新标题', async () => {
  const { ctx, persistence, home } = await boot()
  const source = await persistence.open('source')
  await source.record.append('turn/start', { input: 'one' })
  await source.record.append('user/message', { content: 'one' })
  await source.record.append('assistant/message', { content: 'a1' })
  await source.record.append('turn/end', { steps: 1, outcome: 'completed' })
  await source.record.append('turn/start', { input: 'two' })
  await source.record.append('user/message', { content: 'two' })
  await source.record.append('assistant/message', { content: 'a2' })
  await source.record.append('turn/end', { steps: 1, outcome: 'completed' })
  await persistence.setTitle('source', 'Source')
  await persistence.flush()

  const forked = await forkSession(home, 'source', { atSeq: 3 })
  const events = await readSessionEvents(home, forked)
  assert.equal(events.length, 4)
  assert.equal(events[3]?.type, 'turn/end')
  const listed = await listSessions(home)
  assert.equal(listed.find((session) => session.id === forked)?.title, 'Source (fork)')
  await assert.rejects(() => forkSession(home, 'source', { atSeq: 99 }), /atSeq must be between/)
  await ctx.fiber.dispose()
})
test('8) 非当前格式版本直接失败，不迁移也不读旧旁路文件', async () => {
  const home = await mkdtemp(join(tmpdir(), 'harness-version-'))
  await mkdir(join(home, 'sessions'), { recursive: true })
  const event = { seq: 0, time: Date.now(), type: 'user/message', data: { content: 'old' } }
  for (const [id, version] of [['legacy', 1], ['previous', 2]] as const) {
    const header = { format: 'new-harness.session', version, recordId: id, meta: {} }
    await writeFile(join(home, 'sessions', `${id}.jsonl`), JSON.stringify(header) + '\n' + JSON.stringify(event) + '\n', 'utf8')
  }
  const metaFile = join(home, 'sessions', 'legacy.meta.json')
  const metaText = JSON.stringify({ title: 'Legacy', preset: 'locked' })
  await writeFile(metaFile, metaText, 'utf8')

  const { ctx, persistence } = await boot(home)
  await assert.rejects(() => persistence.open('legacy'), /session format version 1/)
  await assert.rejects(() => persistence.open('previous'), /session format version 2/)
  await assert.rejects(() => readSessionMeta(home, 'legacy'), /session format version 1/)
  // 文件没有被改写，旧旁路文件也没有被读取或删除。
  const firstLine = JSON.parse((await readFile(join(home, 'sessions', 'legacy.jsonl'), 'utf8')).split('\n')[0]!)
  assert.equal(firstLine.version, 1)
  assert.equal(await readFile(metaFile, 'utf8'), metaText)
  assert.equal(SESSION_FORMAT_VERSION, 3)
  await ctx.fiber.dispose()
})

test('9) 一个会话文件同一时刻只有一个写者：持有者活着时第二个进程打不开', async () => {
  const { ctx, persistence, home } = await boot()
  const opened = await persistence.open('exclusive')
  await opened.record.append('user/message', { content: 'hello' })
  await persistence.flush()

  const here = dirname(fileURLToPath(import.meta.url))
  const repoRoot = resolve(here, '..', '..', '..', '..')
  const child = join(here, 'open-child.ts')
  const tsxCli = join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs')
  const run = (): Promise<{ code: number; stdout: string }> => new Promise((resolveChild, reject) => {
    const childProcess = spawn(process.execPath, [tsxCli, child, home, opened.sessionId], {
      cwd: repoRoot,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    childProcess.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
    })
    childProcess.on('error', reject)
    childProcess.on('close', (code) => resolveChild({ code: code ?? -1, stdout }))
  })

  // 父进程持有租约：第二个进程必须当场失败，而不是各自从文件内容起编号。
  const blocked = await run()
  assert.equal(blocked.code, 1, `第二个进程应被拒绝：${blocked.stdout}`)
  assert.match(blocked.stdout, /conflict/)

  // 父进程释放之后才轮得到它；它读到的正是父进程已提交的全部事件。
  await ctx.fiber.dispose()
  const allowed = await run()
  assert.equal(allowed.code, 0, `租约释放后应能打开：${allowed.stdout}`)
  assert.match(allowed.stdout, /events=1/)
})

test('9b) 同进程第二个实例打开同一个会话直接失败，交接才接得过去', async () => {
  const { ctx, persistence, home } = await boot()
  const opened = await persistence.open('handover')
  await opened.record.append('user/message', { content: 'hello' })
  await persistence.flush()

  const second = await boot(home)
  try {
    await assert.rejects(
      () => second.persistence.open('handover'),
      (error: unknown) => error instanceof SessionWriteConflictError
        && error.sessionId === 'handover'
        && error.holderPid === process.pid,
    )
    // 交接：record 带着已提交的日志与 seq 过去，新持有者接着编号。
    const adopted = await second.persistence.open('handover', { takeOver: persistence })
    assert.equal(adopted.record, opened.record)
    assert.equal(adopted.record.seq, 1)
    const next = await adopted.record.append('assistant/message', { content: 'hi' })
    assert.equal(next.seq, 1)
    // 旧持有者不再写这个会话：写权已经交出去了。
    await assert.rejects(() => persistence.updateMeta('handover', { title: 'x' }), /not held by this persistence/)
  } finally {
    await second.ctx.fiber.dispose()
    await ctx.fiber.dispose()
  }
  const events = await readSessionEvents(home, 'handover')
  assert.deepEqual(events.map((event) => event.seq), [0, 1])
})
test('10) 一次 append 失败：事件从未存在，文件逐字节不变，下一条复用同一个 seq', async () => {
  const { ctx, persistence, home } = await boot()
  const opened = await persistence.open()
  await opened.record.append('user/message', { content: 'first' })
  await persistence.flush()

  const file = join(home, 'sessions', `${opened.sessionId}.jsonl`)
  const before = await readFile(file)
  const seqBefore = opened.record.seq
  // 只读日志让追加失败：Windows 是 EPERM，POSIX（非 root）是 EACCES。
  await chmod(file, 0o444)
  await assert.rejects(
    () => opened.record.append('user/message', { content: 'lost' }),
    (error: unknown) => error instanceof SessionCommitError
      && error.sessionId === opened.sessionId
      && error.seq === seqBefore
      // 消息里点名会话与 seq：没进文件的是哪一条，靠它定位。
      && error.message.includes(opened.sessionId)
      && error.message.includes(String(seqBefore)),
  )
  // 提交点前置：失败的那条从未存在——内存没推进，文件逐字节不变。
  assert.equal(opened.record.seq, seqBefore)
  assert.deepEqual(await readFile(file), before)

  // 恢复可写后下一条复用同一个 seq：文件密排，没有洞。
  await chmod(file, 0o666)
  const next = await opened.record.append('user/message', { content: 'after' })
  assert.equal(next.seq, seqBefore)
  await persistence.flush()
  const text = await readFile(file, 'utf8')
  assert.match(text, /"after"/)
  assert.equal(text.includes('"lost"'), false)
  // 重新打开：密排校验通过，会话没有被打坏。先释放写权——同一时刻只有一个写者。
  await ctx.fiber.dispose()
  const reopened = await boot(home)
  const restored = await reopened.persistence.open(opened.sessionId)
  assert.equal(restored.record.seq, seqBefore + 1)
  await reopened.ctx.fiber.dispose()
})
