import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { HealthProbe } from '../src/index.ts'
import {
  createFileDataPlane,
  openReleaseStore,
  readReleaseIdentity,
  ReleaseError,
} from '../src/index.ts'

/** 临时根目录。 */
async function makeRoot(): Promise<string> {
  return await mkdtemp(join(tmpdir(), 'release-store-'))
}

/** 造一个候选目录的选项。 */
interface CandidateOptions {
  /** 发布名。 */
  readonly name?: string
  /** 壳入口内容。 */
  readonly shell?: string
  /** schema 版本标签；参与 schema 内容哈希。 */
  readonly schema?: string
  /** notes 能力的版本标签。 */
  readonly notes?: string
  /** 候选根上的 settings.json 内容。 */
  readonly settings?: string
}

/**
 * 造一个候选目录：整壳 + schema + 一个捆绑能力。
 * @param root - 放候选的目录。
 * @param options - 内容选项。
 * @returns 候选目录绝对路径。
 */
async function makeCandidate(root: string, options: CandidateOptions = {}): Promise<string> {
  const directory = join(root, `candidate-${randomUUID()}`)
  await mkdir(join(directory, 'hostd'), { recursive: true })
  await mkdir(join(directory, 'shell'), { recursive: true })
  await mkdir(join(directory, 'schema'), { recursive: true })
  await mkdir(join(directory, 'capabilities', 'notes'), { recursive: true })
  await writeFile(
    join(directory, 'release.json'),
    `${JSON.stringify({
      name: options.name ?? 'studio-shell',
      hostd: 'hostd',
      hostdEntry: 'main.mjs',
      shell: 'shell',
      schema: 'schema',
      bundle: ['capabilities/notes'],
      entry: 'index.mjs',
      buildRuntime: { node: process.version, tsx: 'test', hash: 'test' },
    })}\n`,
    'utf8',
  )
  await writeFile(join(directory, 'hostd', 'main.mjs'), 'export const hostd = 1\n', 'utf8')
  await writeFile(join(directory, 'shell', 'index.mjs'), options.shell ?? '// release-shell v1\nexport const shell = 1\n', 'utf8')
  await writeFile(join(directory, 'schema', 'schema.json'), `${JSON.stringify({ version: options.schema ?? 'a' })}\n`, 'utf8')
  await writeFile(
    join(directory, 'capabilities', 'notes', 'manifest.json'),
    `${JSON.stringify({ id: 'notes', version: options.notes ?? '1' })}\n`,
    'utf8',
  )
  if (options.settings !== undefined) await writeFile(join(directory, 'settings.json'), options.settings, 'utf8')
  return directory
}

/**
 * 真跑一遍的探针：读候选壳入口，检查它确实是这个壳。
 * @returns 探针。
 */
function entryProbe(): HealthProbe {
  return async (target) => {
    const entry = join(target.directory, target.manifest.shell, target.manifest.entry)
    const source = await readFile(entry, 'utf8')
    return [
      {
        name: 'shell-entry-loads',
        ok: source.includes('release-shell'),
        detail: `${target.releaseId} entry is ${source.length} bytes`,
      },
    ]
  }
}

/**
 * 断言一次调用以指定分类失败。
 * @param run - 调用。
 * @param code - 期望的 code。
 */
async function rejectsWithCode(run: () => Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(run, (error: unknown) => {
    assert.ok(error instanceof ReleaseError, `expected ReleaseError, got ${String(error)}`)
    assert.equal(error.code, code)
    return true
  })
}

test('settings 不进身份，内容字节变才换 releaseId', async () => {
  const root = await makeRoot()
  const base = await makeCandidate(root)
  const first = await readReleaseIdentity(base)
  const withSettings = await makeCandidate(root, { settings: '{"theme":"dark"}' })
  const second = await readReleaseIdentity(withSettings)
  assert.equal(second.releaseId, first.releaseId)

  const otherShell = await readReleaseIdentity(await makeCandidate(root, { shell: '// release-shell v2\nexport const shell = 2\n' }))
  assert.notEqual(otherShell.releaseId, first.releaseId)
  const otherSchema = await readReleaseIdentity(await makeCandidate(root, { schema: 'b' }))
  assert.notEqual(otherSchema.releaseId, first.releaseId)
  assert.notEqual(otherSchema.content.schema, first.content.schema)
  const otherBundle = await readReleaseIdentity(await makeCandidate(root, { notes: '2' }))
  assert.notEqual(otherBundle.releaseId, first.releaseId)
  assert.notEqual(otherBundle.content.bundle, first.content.bundle)
  assert.equal(otherBundle.content.schema, first.content.schema)
})

test('候选是源目录的独立副本：源改了候选不变', async () => {
  const root = await makeRoot()
  const store = await openReleaseStore({ root: join(root, 'store') })
  const source = await makeCandidate(root)
  const before = await readReleaseIdentity(source)
  const staged = await store.stage({ from: source, actor: 'agent' })
  assert.equal(staged.releaseId, before.releaseId)
  assert.ok(staged.directory.startsWith(join(root, 'store', 'candidates')))

  await writeFile(join(source, 'shell', 'index.mjs'), '// release-shell mutated\n', 'utf8')
  const afterSource = await readReleaseIdentity(source)
  assert.notEqual(afterSource.releaseId, staged.releaseId)
  const afterStage = await readReleaseIdentity(staged.directory)
  assert.equal(afterStage.releaseId, staged.releaseId)
})

test('bootstrap 先于一切切换；拒绝在写之前失败', async () => {
  const root = await makeRoot()
  const store = await openReleaseStore({ root: join(root, 'store') })
  const first = await makeCandidate(root)
  await rejectsWithCode(() => store.promote({ stageId: 'nope', actor: 'user' }), 'world-not-bootstrapped')
  await rejectsWithCode(() => store.bootstrap({ from: first, actor: 'agent' }), 'requires-user')
  const record = await store.bootstrap({ from: first, actor: 'host' })
  assert.equal(record.actor, 'host')
  assert.equal(record.health.runtime.status, 'not-run')
  assert.equal(record.health.structural.ok, true)
  await rejectsWithCode(() => store.bootstrap({ from: first, actor: 'user' }), 'world-already-bootstrapped')

  const second = await store.stage({ from: await makeCandidate(root, { shell: '// release-shell v2\n' }), actor: 'user' })
  await store.health(second.stageId, entryProbe())
  await rejectsWithCode(() => store.promote({ stageId: second.stageId, actor: 'agent' }), 'requires-user')
  const current = await store.current()
  assert.equal(current?.release.releaseId, record.releaseId)
  assert.equal((await store.history()).length, 1)
})

test('健康检查失败：切换被拒绝，世界与历史都不动', async () => {
  const root = await makeRoot()
  const store = await openReleaseStore({ root: join(root, 'store') })
  const record = await store.bootstrap({ from: await makeCandidate(root), actor: 'host' })

  const withoutHealth = await store.stage({ from: await makeCandidate(root, { shell: '// release-shell v2\n' }), actor: 'agent' })
  await rejectsWithCode(() => store.promote({ stageId: withoutHealth.stageId, actor: 'user' }), 'stage-unhealthy')

  const broken = await store.stage({ from: await makeCandidate(root, { shell: '// broken shell\n' }), actor: 'agent' })
  const report = await store.health(broken.stageId, entryProbe())
  assert.equal(report.structural.ok, true)
  assert.equal(report.runtime.status, 'failed')
  await rejectsWithCode(() => store.promote({ stageId: broken.stageId, actor: 'user' }), 'stage-unhealthy')

  const thrown = await store.stage({ from: await makeCandidate(root, { shell: '// release-shell v3\n' }), actor: 'agent' })
  const thrownReport = await store.health(thrown.stageId, async () => {
    throw new Error('candidate client crashed before reporting')
  })
  assert.equal(thrownReport.runtime.status, 'failed')
  assert.match(thrownReport.runtime.reason ?? '', /candidate client crashed/)
  await rejectsWithCode(() => store.promote({ stageId: thrown.stageId, actor: 'user' }), 'stage-unhealthy')

  const current = await store.current()
  assert.equal(current?.release.releaseId, record.releaseId)
  assert.equal((await store.history()).length, 1)
})

test('候选内容被改过：健康报告作废，切换拒绝', async () => {
  const root = await makeRoot()
  const store = await openReleaseStore({ root: join(root, 'store') })
  const record = await store.bootstrap({ from: await makeCandidate(root), actor: 'host' })
  const staged = await store.stage({ from: await makeCandidate(root, { shell: '// release-shell v2\n' }), actor: 'agent' })
  await store.health(staged.stageId, entryProbe())
  await writeFile(join(staged.directory, 'shell', 'index.mjs'), '// release-shell tampered\n', 'utf8')
  await rejectsWithCode(() => store.promote({ stageId: staged.stageId, actor: 'user' }), 'stage-content-changed')
  assert.equal((await store.current())?.release.releaseId, record.releaseId)
})

test('健康通过后切换：指针原子指向新世界，内容已安装且重启后仍在', async () => {
  const root = await makeRoot()
  const storeRoot = join(root, 'store')
  const store = await openReleaseStore({ root: storeRoot })
  const first = await store.bootstrap({ from: await makeCandidate(root), actor: 'host' })
  const staged = await store.stage({ from: await makeCandidate(root, { shell: '// release-shell v2\n' }), actor: 'agent' })
  await store.health(staged.stageId, entryProbe())
  const promoted = await store.promote({ stageId: staged.stageId, actor: 'user' })
  assert.equal(promoted.releaseId, staged.releaseId)
  assert.equal(promoted.health.runtime.status, 'passed')
  const entry = (await store.history()).at(-1)
  assert.equal(entry?.kind, 'promote')
  assert.equal(entry?.outcome, 'switched')
  assert.equal(entry?.from, first.releaseId)
  assert.equal(entry?.to, staged.releaseId)
  assert.equal(entry?.outgoingSnapshotId, undefined)
  const installedEntry = await readFile(join(storeRoot, 'releases', staged.releaseId, 'shell', 'index.mjs'), 'utf8')
  assert.match(installedEntry, /release-shell v2/)

  const reopened = await openReleaseStore({ root: storeRoot })
  assert.equal((await reopened.current())?.release.releaseId, staged.releaseId)
  assert.equal((await reopened.history()).length, 2)
})

test('schema 变更没有数据面：切换被拒绝，世界不动', async () => {
  const root = await makeRoot()
  const store = await openReleaseStore({ root: join(root, 'store') })
  const first = await store.bootstrap({ from: await makeCandidate(root), actor: 'host' })
  const staged = await store.stage({ from: await makeCandidate(root, { schema: 'b' }), actor: 'agent' })
  const report = await store.health(staged.stageId, entryProbe())
  assert.equal(report.runtime.status, 'passed')
  await rejectsWithCode(() => store.promote({ stageId: staged.stageId, actor: 'user' }), 'schema-change-requires-data-plane')
  assert.equal((await store.current())?.release.releaseId, first.releaseId)
  assert.equal((await store.history()).length, 1)
})

test('schema 变更带数据面：切换前把旧世界数据快照下来', async () => {
  const root = await makeRoot()
  const dataRoot = join(root, 'data')
  const snapshotRoot = join(root, 'snapshots')
  await mkdir(join(dataRoot, 'sessions'), { recursive: true })
  await writeFile(join(dataRoot, 'sessions', 's1.json'), '{"turn":1}', 'utf8')
  await writeFile(join(dataRoot, 'settings.json'), '{"theme":"dark"}', 'utf8')
  const plane = createFileDataPlane({ dataRoot, snapshotRoot, include: ['sessions'] })
  const store = await openReleaseStore({ root: join(root, 'store'), data: plane })
  await store.bootstrap({ from: await makeCandidate(root), actor: 'host' })
  const staged = await store.stage({ from: await makeCandidate(root, { schema: 'b' }), actor: 'agent' })
  await store.health(staged.stageId, entryProbe())
  await store.promote({ stageId: staged.stageId, actor: 'user' })
  const entry = (await store.history()).at(-1)
  assert.equal(typeof entry?.outgoingSnapshotId, 'string')
  const snapshot = await plane.read(entry?.outgoingSnapshotId ?? '')
  assert.ok(snapshot !== undefined)
  assert.deepEqual(snapshot.files.map((file) => file.path), ['sessions/s1.json'])
  const copied = await readFile(join(snapshotRoot, entry?.outgoingSnapshotId ?? '', 'files', 'sessions', 's1.json'), 'utf8')
  assert.equal(copied, '{"turn":1}')
  assert.equal(await readFile(join(dataRoot, 'settings.json'), 'utf8'), '{"theme":"dark"}')
})

test('同一 schema 回滚：指针回退、数据不动', async () => {
  const root = await makeRoot()
  const store = await openReleaseStore({ root: join(root, 'store') })
  const first = await store.bootstrap({ from: await makeCandidate(root), actor: 'host' })
  const staged = await store.stage({ from: await makeCandidate(root, { shell: '// release-shell v2\n' }), actor: 'agent' })
  await store.health(staged.stageId, entryProbe())
  await store.promote({ stageId: staged.stageId, actor: 'user' })
  await writeFile(join(root, 'note-after-promote.txt'), 'kept', 'utf8')

  const result = await store.rollback({ actor: 'user', reason: 'shell breaks the dialog' })
  assert.equal(result.release.releaseId, first.releaseId)
  assert.equal(result.previousReleaseId, staged.releaseId)
  assert.equal(result.restoredSnapshotId, undefined)
  assert.equal((await store.current())?.release.releaseId, first.releaseId)
  assert.equal(await readFile(join(root, 'note-after-promote.txt'), 'utf8'), 'kept')
  const entry = (await store.history()).at(-1)
  assert.equal(entry?.kind, 'rollback')
  assert.equal(entry?.outcome, 'switched')
  assert.equal(entry?.reason, 'shell breaks the dialog')

  // 同一个候选再切回去：指针动，已安装记录不重复。
  await store.promote({ stageId: staged.stageId, actor: 'user' })
  assert.equal((await store.releases()).length, 2)
  assert.equal((await store.current())?.release.releaseId, staged.releaseId)
})

test('跨 schema 回滚：数据恢复到快照内容，被丢弃的数据另存一份', async () => {
  const root = await makeRoot()
  const dataRoot = join(root, 'data')
  const snapshotRoot = join(root, 'snapshots')
  await mkdir(join(dataRoot, 'sessions'), { recursive: true })
  await writeFile(join(dataRoot, 'sessions', 's1.json'), '{"turn":1}', 'utf8')
  await writeFile(join(dataRoot, 'settings.json'), '{"theme":"dark"}', 'utf8')
  const plane = createFileDataPlane({ dataRoot, snapshotRoot, include: ['sessions'] })
  const store = await openReleaseStore({ root: join(root, 'store'), data: plane })
  const first = await store.bootstrap({ from: await makeCandidate(root), actor: 'host' })
  const staged = await store.stage({ from: await makeCandidate(root, { schema: 'b' }), actor: 'agent' })
  await store.health(staged.stageId, entryProbe())
  await store.promote({ stageId: staged.stageId, actor: 'user' })

  await writeFile(join(dataRoot, 'sessions', 's1.json'), '{"turn":2}', 'utf8')
  await writeFile(join(dataRoot, 'sessions', 's2.json'), '{"turn":3}', 'utf8')
  await writeFile(join(dataRoot, 'settings.json'), '{"theme":"light"}', 'utf8')

  const result = await store.rollback({ actor: 'user', reason: 'schema b loses notes' })
  assert.equal(result.release.releaseId, first.releaseId)
  assert.equal(typeof result.restoredSnapshotId, 'string')
  assert.equal(typeof result.outgoingSnapshotId, 'string')
  const restored = await readFile(join(dataRoot, 'sessions', 's1.json'), 'utf8')
  assert.equal(restored, '{"turn":1}')
  await assert.rejects(readFile(join(dataRoot, 'sessions', 's2.json'), 'utf8'))
  const discarded = await readFile(join(snapshotRoot, result.outgoingSnapshotId ?? '', 'files', 'sessions', 's2.json'), 'utf8')
  assert.equal(discarded, '{"turn":3}')
  assert.equal(await readFile(join(dataRoot, 'settings.json'), 'utf8'), '{"theme":"light"}')
})

test('回滚目标内容被改动：拒绝回滚，指针不动', async () => {
  const root = await makeRoot()
  const storeRoot = join(root, 'store')
  const store = await openReleaseStore({ root: storeRoot })
  const first = await store.bootstrap({ from: await makeCandidate(root), actor: 'host' })
  const staged = await store.stage({ from: await makeCandidate(root, { shell: '// release-shell v2\n' }), actor: 'agent' })
  await store.health(staged.stageId, entryProbe())
  await store.promote({ stageId: staged.stageId, actor: 'user' })
  await writeFile(join(storeRoot, 'releases', first.releaseId, 'shell', 'index.mjs'), '// release-shell corrupted\n', 'utf8')
  await rejectsWithCode(() => store.rollback({ actor: 'user' }), 'release-content-corrupt')
  assert.equal((await store.current())?.release.releaseId, staged.releaseId)
})

test('回滚需要的快照不在磁盘上：明确失败，不从 live 目录顶替', async () => {
  const root = await makeRoot()
  const dataRoot = join(root, 'data')
  const snapshotRoot = join(root, 'snapshots')
  await mkdir(join(dataRoot, 'sessions'), { recursive: true })
  await writeFile(join(dataRoot, 'sessions', 's1.json'), '{"turn":1}', 'utf8')
  const plane = createFileDataPlane({ dataRoot, snapshotRoot, include: ['sessions'] })
  const store = await openReleaseStore({ root: join(root, 'store'), data: plane })
  await store.bootstrap({ from: await makeCandidate(root), actor: 'host' })
  const staged = await store.stage({ from: await makeCandidate(root, { schema: 'b' }), actor: 'agent' })
  await store.health(staged.stageId, entryProbe())
  await store.promote({ stageId: staged.stageId, actor: 'user' })
  const snapshotId = (await store.history()).at(-1)?.outgoingSnapshotId ?? ''
  await rm(join(snapshotRoot, snapshotId), { recursive: true, force: true })
  await rejectsWithCode(() => store.rollback({ actor: 'user' }), 'rollback-snapshot-missing')
  assert.equal((await store.current())?.release.releaseId, staged.releaseId)
})

test('状态文件坏掉：打开时明确失败，不当成空世界', async () => {
  const root = await makeRoot()
  const storeRoot = join(root, 'store')
  await mkdir(storeRoot, { recursive: true })
  await writeFile(join(storeRoot, 'state.json'), '{"schemaVersion":1,"releases":', 'utf8')
  await rejectsWithCode(() => openReleaseStore({ root: storeRoot }), 'store-corrupt')
})
