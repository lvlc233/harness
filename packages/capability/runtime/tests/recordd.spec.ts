import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import {
  CAPABILITY_RECORD_ID,
  CapabilityHostError,
  CapabilityRecordLog,
  createCapabilityDaemon,
  createCapabilityRuntime,
  foldCapabilityEvents,
  loadCapabilities,
} from '../src/index.ts'
import type { CapabilityDaemon } from '../src/index.ts'
import type { RecordEvent } from '@new-harness/record'
import { brandString } from '@new-harness/brand'
import type { RecordId } from '@new-harness/record'
import { Context } from 'cordis'
import { RecordStore } from '@new-harness/record'

/** 随包发布的 notes 能力目录。 */
const CAPABILITIES_DIR = fileURLToPath(new URL('../capabilities', import.meta.url))

/**
 * 造一个临时 home。
 * @returns 目录。
 */
async function makeHome(): Promise<string> {
  return await mkdtemp(join(tmpdir(), 'capability-recordd-'))
}

/**
 * 造一个 daemon，身份表由测试给定。
 * @param home - home。
 * @param catalog - capabilityId → packageHash。
 * @returns daemon。
 */
async function makeDaemon(
  home: string,
  catalog: Readonly<Record<string, string>> = { 'harness.notes': 'hash-notes' },
): Promise<CapabilityDaemon> {
  return await createCapabilityDaemon({ home, identity: (id) => catalog[id] })
}

/**
 * 断言调用以指定错误码失败。
 * @param run - 调用。
 * @param code - 期望错误码。
 */
async function rejectsWithCode(run: () => Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(run, (error: unknown) => {
    assert.ok(error instanceof CapabilityHostError, `expected CapabilityHostError, got ${String(error)}`)
    assert.equal(error.code, code)
    return true
  })
}

/** 一条会话范围 preview 请求。 */
function previewOf(holderId: string, target = 'session-1') {
  return {
    capabilityId: 'harness.notes',
    holderId,
    scope: 'conversation' as const,
    target,
    createdBy: 'user' as const,
  }
}

/**
 * 造一条已提交事件。
 * @param seq - 位置。
 * @param type - 类型。
 * @param data - 负载。
 * @param time - 事件时间。
 * @returns 事件。
 */
function event(seq: number, type: string, data: unknown, time = 1_000 + seq): RecordEvent {
  return { seq, time, type, data } as RecordEvent
}

test('fold turns capability events into activation, lease and settlement facts', () => {
  const events: RecordEvent[] = [
    event(0, 'capability/preview', {
      activationId: 'a1',
      capabilityId: 'harness.notes',
      packageHash: 'h',
      scope: 'conversation',
      target: 'session-1',
      stateNamespace: 'harness.notes@preview:a1',
      createdBy: 'user',
      holderId: 'studio:1',
      expiresAt: 9_999,
    }, 1_000),
    event(1, 'user/message', { content: '你好' }, 1_001),
    event(2, 'capability/keep', { activationId: 'a1', actor: 'user' }, 1_002),
  ]
  const fold = foldCapabilityEvents(events)
  assert.equal(fold.activations.length, 1)
  const [record] = fold.activations
  assert.equal(record?.status, 'active')
  assert.equal(record?.createdAt, 1_000)
  assert.equal(record?.leaseEnd?.outcome, 'kept')
  assert.equal(record?.leaseEnd?.actor, 'user')
  assert.equal(record?.leaseEnd?.at, 1_002)
  assert.equal(fold.settlements.length, 1)
  assert.equal(fold.settlements[0]?.outcome, 'kept')

  const detached = foldCapabilityEvents([
    event(0, 'capability/preview', {
      activationId: 'a2',
      capabilityId: 'harness.notes',
      packageHash: 'h',
      scope: 'home',
      target: 'local',
      stateNamespace: 'harness.notes@preview:a2',
      createdBy: 'agent',
      holderId: 'tui:1',
      expiresAt: 9_999,
    }, 2_000),
    event(1, 'capability/detach', { activationId: 'a2', holderId: 'tui:1', reason: 'holder-detached' }, 2_001),
  ])
  assert.equal(detached.activations[0]?.status, 'inactive')
  assert.equal(detached.settlements[0]?.outcome, 'detached')
  assert.equal(detached.settlements[0]?.reason, 'holder-detached')
  assert.equal(detached.settlements[0]?.actor, 'host')
})

test('fold refuses a corrupt sequence instead of guessing', () => {
  assert.throws(
    () => foldCapabilityEvents([event(0, 'capability/keep', { activationId: 'nope', actor: 'user' })]),
    /unknown activation/,
  )
  const preview = event(0, 'capability/preview', {
    activationId: 'a1',
    capabilityId: 'harness.notes',
    packageHash: 'h',
    scope: 'conversation',
    target: 's',
    stateNamespace: 'ns',
    createdBy: 'user',
    holderId: 'h',
    expiresAt: 9_999,
  }, 1_000)
  assert.throws(
    () => foldCapabilityEvents([preview, event(1, 'capability/keep', { activationId: 'a1', actor: 'user' }, 1_500), event(2, 'capability/keep', { activationId: 'a1', actor: 'user' }, 1_600)]),
    /not a live preview/,
  )
  assert.throws(
    () => foldCapabilityEvents([event(0, 'capability/state', { key: 'k', version: 2, value: 1 })]),
    /expected 1/,
  )
})

test('the daemon is the single writer of one home and rebuilds from the record', async () => {
  const home = await makeHome()
  try {
    const first = await makeDaemon(home)
    await first.attach({ holderId: 'studio:1' })
    const preview = await first.preview(previewOf('studio:1'))
    const kept = await first.keep({ id: preview.id, actor: 'user', origin: 'explicit' })
    assert.equal(kept.status, 'active')
    await assert.rejects(() => makeDaemon(home), /another capability record daemon/)
    await first.close()

    // 重启：全部事实从 record 重建，没有第二份状态。
    const second = await makeDaemon(home)
    const state = await second.state()
    assert.deepEqual(state.active.map((record) => record.id), [preview.id])
    assert.deepEqual(state.previews, [])
    assert.equal(state.settlements[0]?.outcome, 'kept')
    assert.equal((await second.history())[0]?.id, preview.id)
    await second.close()
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('a restarted daemon settles leftover previews by appending detach events', async () => {
  const home = await makeHome()
  try {
    // 模拟上一个进程带着 live preview 直接消失：绕过 daemon.close() 只写日志。
    const log = await CapabilityRecordLog.open({ home })
    await log.append('capability/preview', {
      activationId: 'leftover',
      capabilityId: 'harness.notes',
      packageHash: 'hash-notes',
      scope: 'conversation',
      target: 'session-1',
      stateNamespace: 'harness.notes@preview:leftover',
      createdBy: 'user',
      holderId: 'studio:1',
      expiresAt: Date.now() + 60_000,
    })
    await log.flush()
    await log.close()

    const daemon = await makeDaemon(home)
    const state = await daemon.state()
    assert.deepEqual(state.previews, [])
    const settlement = state.settlements[0]
    assert.equal(settlement?.activationId, 'leftover')
    assert.equal(settlement?.outcome, 'detached')
    assert.equal(settlement?.reason, 'host-restart')
    await daemon.close()
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('a home has exactly one capability record and no activations.json', async () => {
  const home = await makeHome()
  try {
    const daemon = await makeDaemon(home)
    await daemon.attach({ holderId: 'studio:1' })
    const preview = await daemon.preview(previewOf('studio:1'))
    await daemon.keep({ id: preview.id, actor: 'user', origin: 'explicit' })
    await daemon.close()
    const records = await readdir(join(home, 'records'))
    assert.deepEqual(records.sort(), ['capabilities.jsonl'])
    const names = await readdir(home)
    assert.deepEqual(names, ['records'])
    const first = await readFile(join(home, 'records', 'capabilities.jsonl'), 'utf8')
    const header = JSON.parse(first.split('\n')[0]!) as { recordId: string }
    assert.equal(header.recordId, CAPABILITY_RECORD_ID)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('deriveMessages never includes capability events', async () => {
  const ctx = new Context()
  const store = new RecordStore(ctx)
  const record = store.restore(brandString<RecordId>('conversation-1'), [], { kind: 'memory' })
  await record.append('user/message', { content: '你好' })
  await record.append('capability/preview', {
    activationId: 'a1',
    capabilityId: 'harness.notes',
    packageHash: 'h',
    scope: 'conversation',
    target: 'conversation-1',
    stateNamespace: 'ns',
    createdBy: 'user',
    holderId: 'studio:1',
    expiresAt: Date.now() + 60_000,
  })
  await record.append('capability/expire', { activationId: 'a1', reason: 'lease-expired' })
  await record.append('assistant/message', { content: '在' })
  const messages = record.deriveMessages()
  assert.equal(messages.length, 2)
  assert.deepEqual(messages.map((message) => message.role), ['user', 'assistant'])
  assert.equal(record.events().length, 4)
})

test('two shells share one record: preview/keep are visible across holders', async () => {
  const home = await makeHome()
  try {
    const daemon = await makeDaemon(home)
    const web = await daemon.attach({ holderId: 'studio:1' })
    assert.deepEqual(web.attached, ['studio:1'])
    const preview = await daemon.preview(previewOf('studio:1'))

    // TUI 接入同一个 daemon：不结算 Web 的 live preview。
    const tui = await daemon.attach({ holderId: 'tui:1' })
    assert.deepEqual(tui.settlements, [])
    assert.equal((await daemon.previews())[0]?.id, preview.id)

    // TUI 也能看到并保留同一条 preview。
    const kept = await daemon.keep({ id: preview.id, actor: 'user', origin: 'explicit' })
    assert.equal(kept.status, 'active')
    const webView = await daemon.state()
    assert.deepEqual(webView.active.map((record) => record.id), [preview.id])
    assert.deepEqual(webView.attached, ['studio:1', 'tui:1'])

    // TUI 离开只结算自己的 preview。
    const tuiPreview = await daemon.preview(previewOf('tui:1'))
    const detached = await daemon.detach({ holderId: 'tui:1' })
    assert.deepEqual(detached.settlements.map((row) => row.activationId), [tuiPreview.id])
    assert.equal(detached.settlements[0]?.reason, 'holder-detached')
    const after = await daemon.state()
    assert.deepEqual(after.active.map((record) => record.id), [preview.id])
    assert.deepEqual(after.previews, [])
    await daemon.close()
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('expired previews are settled by appended expire events', async () => {
  const home = await makeHome()
  try {
    const daemon = await makeDaemon(home)
    await daemon.attach({ holderId: 'studio:1' })
    // 租期要长到足以让「到期前仍 live」的断言不受调度抖动影响。
    const preview = await daemon.preview({ ...previewOf('studio:1'), leaseMs: 300 })
    assert.equal(preview.status, 'preview')
    assert.deepEqual(await daemon.previews(), [preview])
    await delay(350)
    const settlements = await daemon.sweep()
    assert.deepEqual(settlements.map((row) => row.outcome), ['expired'])
    assert.deepEqual(await daemon.previews(), [])
    const records = await readFile(join(home, 'records', 'capabilities.jsonl'), 'utf8')
    assert.match(records, /capability\/expire/)
    // 到期之后的 keep 明确失败，不能复活租约。
    await rejectsWithCode(() => daemon.keep({ id: preview.id, actor: 'user', origin: 'explicit' }), 'keep-not-preview')
    await daemon.close()
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('an approval flag cannot promote a preview', async () => {
  const home = await makeHome()
  try {
    const daemon = await makeDaemon(home)
    await daemon.attach({ holderId: 'studio:1' })
    const preview = await daemon.preview(previewOf('studio:1'))
    await rejectsWithCode(
      () => daemon.keep({ id: preview.id, actor: 'user', origin: 'approval-flag' }),
      'keep-requires-explicit-consent',
    )
    await rejectsWithCode(
      () => daemon.keep({ id: preview.id, actor: 'agent', origin: 'explicit' }),
      'keep-requires-user',
    )
    assert.equal((await daemon.previews())[0]?.id, preview.id)
    assert.deepEqual(await daemon.active(), [])
    await daemon.close()
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('corrupt records fail loudly; a half-written tail is repaired on open', async () => {
  const home = await makeHome()
  try {
    const log = await CapabilityRecordLog.open({ home })
    await log.append('capability/preview', {
      activationId: 'a1',
      capabilityId: 'harness.notes',
      packageHash: 'hash-notes',
      scope: 'home',
      target: 'local',
      stateNamespace: 'ns',
      createdBy: 'user',
      holderId: 'studio:1',
      expiresAt: Date.now() + 60_000,
    })
    await log.flush()
    await log.close()
    const file = join(home, 'records', 'capabilities.jsonl')

    // 末尾半行：按恢复规则原子截掉，daemon 仍能启动。
    await writeFile(file, `${await readFile(file, 'utf8')}{"seq":1,"time":`, 'utf8')
    const repaired = await makeDaemon(home)
    assert.equal((await repaired.history()).length, 1)
    await repaired.close()

    // 中间损坏：明确失败，不把坏日志当成空。
    const lines = (await readFile(file, 'utf8')).split('\n')
    const broken = [lines[0], lines[1], '{oops', lines[2]].join('\n')
    await writeFile(file, broken, 'utf8')
    await assert.rejects(() => makeDaemon(home), /corrupt/)

    // 完整写完（以换行结尾）但 JSON 坏的最后一行是损坏，不是崩溃半行。
    const header = lines[0]!
    await writeFile(file, `${header}\n{"seq":0,"time":1,"type":"capability/preview","data":{bad}}\n`, 'utf8')
    await assert.rejects(() => makeDaemon(home), /corrupt/)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('notes runs record-first: preview writes are isolated and state survives rebuild', async () => {
  const home = await makeHome()
  try {
    const catalog = (await loadCapabilities(CAPABILITIES_DIR)).capabilities
    assert.equal(catalog.length, 1)
    const notes = catalog[0]!
    const daemon = await makeDaemon(home, { [notes.manifest.id]: notes.packageHash })
    const runtime = await createCapabilityRuntime({
      root: join(home, 'capabilities'),
      state: daemon.states,
      harness: () => ({ ctx: {} as never, sessionId: 'session-1', modelSelection: { provider: 'p', model: 'm' } }),
      builtins: catalog,
    })
    await daemon.attach({ holderId: 'studio:1' })
    const preview = await daemon.preview(previewOf('studio:1'))
    const trial = await runtime.invoke('harness.notes.add', { text: '试用里记的' }, 'user', 'session-1', undefined, {
      preview: true,
      stateNamespace: preview.stateNamespace,
      activationId: preview.id,
    })
    assert.equal(trial.status, 'done')
    const live = await runtime.invoke('harness.notes.list', {}, 'user', 'session-1')
    assert.equal((live.result as { notes: unknown[] }).notes.length, 0)
    const inTrial = await runtime.invoke('harness.notes.list', {}, 'user', 'session-1', undefined, {
      stateNamespace: preview.stateNamespace,
      activationId: preview.id,
    })
    assert.equal((inTrial.result as { notes: unknown[] }).notes.length, 1)
    await daemon.recordAction({
      activationId: preview.id,
      capabilityId: notes.manifest.id,
      actionId: 'harness.notes.add',
      status: 'done',
      receipt: trial.receipt,
      ...(trial.stateVersion === undefined ? {} : { stateVersion: trial.stateVersion }),
    })
    await daemon.keep({ id: preview.id, actor: 'user', origin: 'explicit' })
    const keptAdd = await runtime.invoke('harness.notes.add', { text: '保留后记的' }, 'user', 'session-1')
    assert.equal(keptAdd.status, 'done')
    await daemon.close()

    // 重启后 state 与 action 都从 record 事件恢复。
    const rebuilt = await makeDaemon(home, { [notes.manifest.id]: notes.packageHash })
    const runtime2 = await createCapabilityRuntime({
      root: join(home, 'capabilities'),
      state: rebuilt.states,
      harness: () => ({ ctx: {} as never, sessionId: 'session-1', modelSelection: { provider: 'p', model: 'm' } }),
      builtins: catalog,
    })
    const liveAfter = await runtime2.invoke('harness.notes.list', {}, 'user', 'session-1')
    assert.equal((liveAfter.result as { notes: unknown[] }).notes.length, 1)
    const folded = foldCapabilityEvents(rebuilt.log.events())
    assert.equal(folded.actions.length, 1)
    assert.equal(folded.actions[0]?.actionId, 'harness.notes.add')
    const recordText = await readFile(join(home, 'records', 'capabilities.jsonl'), 'utf8')
    assert.match(recordText, /capability\/state/)
    assert.match(recordText, /capability\/action/)
    await rebuilt.close()
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('a second capability uses the same record protocol', async () => {
  const home = await makeHome()
  const extra = await mkdtemp(join(tmpdir(), 'capability-extra-'))
  try {
    const dir = join(extra, 'timer')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'manifest.json'), JSON.stringify({
      id: 'acme.timer',
      version: '1.0.0',
      capabilityApi: 1,
      title: '计时',
      description: '开一个计时器',
      permissions: ['state:session'],
      actions: [{
        id: 'acme.timer.start',
        title: '开始计时',
        description: '开始一个计时',
        examples: ['计时五分钟'],
        input: { type: 'object', properties: { minutes: { type: 'number' } }, required: ['minutes'], additionalProperties: false },
        authority: ['user'],
        confirmation: 'required',
        effects: ['write-state'],
        stateWrite: { mode: 'replace' },
      }],
      state: {
        schema: { type: 'object', properties: { running: { type: 'boolean' } }, required: ['running'], additionalProperties: false },
        scope: 'session',
        onUninstall: 'delete',
        onSessionDelete: 'delete',
      },
    }), 'utf8')
    await writeFile(join(dir, 'server.mjs'), 'export const actions = { "acme.timer.start": async () => ({ receipt: "已开始", state: { running: true } }) }', 'utf8')
    const timer = (await loadCapabilities(extra)).capabilities[0]!
    const notes = (await loadCapabilities(CAPABILITIES_DIR)).capabilities[0]!
    assert.equal(timer.manifest.id, 'acme.timer')
    const daemon = await makeDaemon(home, {
      [notes.manifest.id]: notes.packageHash,
      [timer.manifest.id]: timer.packageHash,
    })
    await daemon.attach({ holderId: 'studio:1' })
    const preview = await daemon.preview({
      capabilityId: 'acme.timer',
      holderId: 'studio:1',
      scope: 'conversation',
      target: 'session-1',
      createdBy: 'agent',
    })
    assert.equal(preview.status, 'preview')
    await daemon.cancel({ id: preview.id, actor: 'user' })
    const folded = foldCapabilityEvents(daemon.log.events())
    assert.deepEqual(folded.settlements.map((row) => row.outcome), ['cancelled'])
    await daemon.close()
  } finally {
    await rm(extra, { recursive: true, force: true })
    await rm(home, { recursive: true, force: true })
  }
})

test('fork inherits conversation activations and deletion retires them', async () => {
  const home = await makeHome()
  try {
    const daemon = await makeDaemon(home)
    await daemon.attach({ holderId: 'studio:1' })
    const preview = await daemon.preview(previewOf('studio:1', 'session-a'))
    await daemon.keep({ id: preview.id, actor: 'user', origin: 'explicit' })

    // fork：新 record 继承来源的 conversation 激活（append inherit 事件）。
    const inherited = await daemon.inheritRecord('session-a', 'session-b')
    assert.equal(inherited.length, 1)
    assert.equal(inherited[0]?.capabilityId, 'harness.notes')
    assert.equal(inherited[0]?.target, 'session-b')
    assert.equal(inherited[0]?.status, 'active')
    const types = daemon.log.events().map((event) => event.type)
    assert.ok(types.includes('capability/inherit'))

    // 删除来源 record：只把它上面的 conversation 激活结束掉，目标 record 不受影响。
    const retired = await daemon.retireRecord('session-a', 'record-deleted')
    assert.equal(retired.length, 1)
    assert.equal(retired[0]?.outcome, 'retired')
    assert.equal(retired[0]?.reason, 'record-deleted')
    const state = await daemon.state()
    assert.deepEqual(state.active.map((record) => record.target), ['session-b'])
    // 同一记录再 retire 是幂等空操作（删除流程可能重试），不产生新结算。
    assert.deepEqual(await daemon.retireRecord('session-a', 'record-deleted'), [])
    await daemon.close()
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('retireRecord also ends live previews on the deleted record', async () => {
  const home = await makeHome()
  try {
    const daemon = await makeDaemon(home)
    await daemon.attach({ holderId: 'studio:1' })
    const preview = await daemon.preview(previewOf('studio:1', 'session-a'))
    const retired = await daemon.retireRecord('session-a', 'record-deleted')
    assert.deepEqual(retired.map((row) => row.activationId), [preview.id])
    assert.equal(retired[0]?.outcome, 'retired')
    assert.deepEqual(await daemon.previews(), [])
    await daemon.close()
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
test('a closed daemon refuses further requests and the record file stays readable', async () => {
  const home = await makeHome()
  try {
    const daemon = await makeDaemon(home)
    await daemon.attach({ holderId: 'studio:1' })
    const preview = await daemon.preview(previewOf('studio:1'))
    const settlements = await daemon.close()
    assert.deepEqual(settlements.map((row) => row.outcome), ['detached'])
    assert.equal(settlements[0]?.reason, 'host-shutdown')
    assert.equal(settlements[0]?.activationId, preview.id)
    await rejectsWithCode(() => daemon.state(), 'host-closed')
    await stat(join(home, 'records', 'capabilities.jsonl'))
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
