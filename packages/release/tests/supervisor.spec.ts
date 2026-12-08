import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { DataPlane, HealthProbe, ReleaseStore } from '../src/index.ts'
import { openReleaseStore, openReleaseSupervisor, ReleaseError } from '../src/index.ts'

/** 临时根目录。 */
async function makeRoot(): Promise<string> {
  return await mkdtemp(join(tmpdir(), 'release-supervisor-'))
}

/** 造一个候选目录的选项。 */
interface CandidateOptions {
  /** 壳入口内容。 */
  readonly shell?: string
  /** schema 版本标签。 */
  readonly schema?: string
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
      name: 'studio-shell',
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
  await writeFile(join(directory, 'capabilities', 'notes', 'manifest.json'), `${JSON.stringify({ id: 'notes', version: '1' })}\n`, 'utf8')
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
    return [{ name: 'shell-entry-loads', ok: source.includes('release-shell'), detail: `${source.length} bytes` }]
  }
}

/**
 * 起一个已 bootstrap 的世界。
 * @param root - 临时根。
 * @param data - 可选数据面。
 * @returns 存储、首个 release 的记录与监督器。
 */
async function makeWorld(
  root: string,
  data?: DataPlane,
): Promise<{ store: ReleaseStore; releaseId: string; storeRoot: string }> {
  const storeRoot = join(root, 'store')
  const store = await openReleaseStore({ root: storeRoot, ...(data === undefined ? {} : { data }) })
  const record = await store.bootstrap({ from: await makeCandidate(root), actor: 'host' })
  return { store, releaseId: record.releaseId, storeRoot }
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

test('世界没 bootstrap：壳不能接入，候选也不能开', async () => {
  const root = await makeRoot()
  const store = await openReleaseStore({ root: join(root, 'store') })
  const supervisor = await openReleaseSupervisor({ store, probe: entryProbe() })
  await rejectsWithCode(() => supervisor.attach({ medium: 'web', clientId: 'client-1' }), 'world-not-bootstrapped')
  await rejectsWithCode(
    async () => await supervisor.openCandidate({ medium: 'web', from: await makeCandidate(root), actor: 'agent' }),
    'world-not-bootstrapped',
  )
})

test('app 没有实现物：候选介质被拒绝，不按 web 猜', async () => {
  const root = await makeRoot()
  const { store } = await makeWorld(root)
  const supervisor = await openReleaseSupervisor({ store, probe: entryProbe() })
  await rejectsWithCode(
    () => supervisor.openCandidate({ medium: 'app' as 'web', from: join(root, 'missing'), actor: 'user' }),
    'medium-unsupported',
  )
  await rejectsWithCode(
    () => supervisor.attach({ medium: 'app' as 'web', clientId: 'client-app' }),
    'medium-unsupported',
  )
})

test('候选：世界不动、上一壳保留；保留后切世界并点名要关的客户端', async () => {
  const root = await makeRoot()
  const { store, releaseId } = await makeWorld(root)
  const supervisor = await openReleaseSupervisor({ store, probe: entryProbe() })
  await supervisor.attach({ medium: 'web', clientId: 'client-1' })

  const candidate = await supervisor.openCandidate({
    medium: 'web',
    from: await makeCandidate(root, { shell: '// release-shell v2\n' }),
    actor: 'agent',
  })
  assert.equal(candidate.status, 'opening')
  assert.equal(candidate.preservedReleaseId, releaseId)
  assert.equal((await store.current())?.release.releaseId, releaseId)

  const live = await supervisor.candidateReady({ candidateId: candidate.id, clientId: 'candidate-1' })
  assert.equal(live.status, 'live')
  assert.equal(live.clientId, 'candidate-1')

  await rejectsWithCode(() => supervisor.keep({ candidateId: candidate.id, actor: 'agent' }), 'keep-requires-user')
  const kept = await supervisor.keep({ candidateId: candidate.id, actor: 'user' })
  assert.equal(kept.candidate.status, 'kept')
  assert.equal(kept.promoted.releaseId, candidate.releaseId)
  assert.deepEqual([...kept.closeClients], ['client-1'])
  assert.equal((await store.current())?.release.releaseId, candidate.releaseId)
  const previousShell = await readFile(join(root, 'store', 'releases', releaseId, 'shell', 'index.mjs'), 'utf8')
  assert.match(previousShell, /release-shell v1/)
})

test('健康检查失败：候选置 failed，世界不动', async () => {
  const root = await makeRoot()
  const { store, releaseId } = await makeWorld(root)
  const supervisor = await openReleaseSupervisor({ store, probe: entryProbe() })
  await rejectsWithCode(
    async () =>
      await supervisor.openCandidate({ medium: 'web', from: await makeCandidate(root, { shell: '// broken shell\n' }), actor: 'agent' }),
    'candidate-unhealthy',
  )
  const candidates = await supervisor.list()
  assert.equal(candidates.length, 1)
  assert.equal(candidates[0]?.status, 'failed')
  assert.equal(candidates[0]?.health.runtime.status, 'failed')
  assert.equal((await store.current())?.release.releaseId, releaseId)
})

test('丢弃与失败：世界不动，候选内容留着当证据', async () => {
  const root = await makeRoot()
  const { store, releaseId } = await makeWorld(root)
  const supervisor = await openReleaseSupervisor({ store, probe: entryProbe() })
  const opening = await supervisor.openCandidate({
    medium: 'tui',
    from: await makeCandidate(root, { shell: '// release-shell v2\n' }),
    actor: 'user',
  })
  const discarded = await supervisor.discard(opening.id, 'user closed the candidate')
  assert.equal(discarded.status, 'discarded')
  assert.equal(discarded.note, 'user closed the candidate')
  await rejectsWithCode(() => supervisor.discard(opening.id), 'candidate-settled')

  const live = await supervisor.openCandidate({
    medium: 'tui',
    from: await makeCandidate(root, { shell: '// release-shell v3\n' }),
    actor: 'user',
  })
  await supervisor.candidateReady({ candidateId: live.id, clientId: 'candidate-tui' })
  const failed = await supervisor.fail(live.id, 'candidate process exited with code 1')
  assert.equal(failed.status, 'failed')
  assert.equal(failed.note, 'candidate process exited with code 1')
  assert.equal((await store.current())?.release.releaseId, releaseId)
  assert.equal((await store.stages()).length, 2)
})

test('重启：未结算候选按 host-restart 丢弃，世界不动', async () => {
  const root = await makeRoot()
  const { store, releaseId } = await makeWorld(root)
  const supervisor = await openReleaseSupervisor({ store, probe: entryProbe() })
  const candidate = await supervisor.openCandidate({
    medium: 'web',
    from: await makeCandidate(root, { shell: '// release-shell v2\n' }),
    actor: 'user',
  })
  await supervisor.candidateReady({ candidateId: candidate.id, clientId: 'candidate-1' })

  const reopened = await openReleaseSupervisor({ store, probe: entryProbe() })
  const candidates = await reopened.list()
  assert.equal(candidates.length, 1)
  assert.equal(candidates[0]?.status, 'discarded')
  assert.equal(candidates[0]?.note, 'host-restart')
  assert.equal((await store.current())?.release.releaseId, releaseId)
  assert.deepEqual(await reopened.shells(), [])
})

test('切换被存储拒绝：候选置 failed，世界不动', async () => {
  const root = await makeRoot()
  const { store, releaseId } = await makeWorld(root)
  const supervisor = await openReleaseSupervisor({ store, probe: entryProbe() })
  const candidate = await supervisor.openCandidate({
    medium: 'web',
    from: await makeCandidate(root, { schema: 'b' }),
    actor: 'agent',
  })
  await supervisor.candidateReady({ candidateId: candidate.id, clientId: 'candidate-1' })
  await rejectsWithCode(() => supervisor.keep({ candidateId: candidate.id, actor: 'user' }), 'schema-change-requires-data-plane')
  const candidates = await supervisor.list()
  assert.equal(candidates[0]?.status, 'failed')
  assert.match(candidates[0]?.note ?? '', /keep-rejected: schema-change-requires-data-plane/)
  assert.equal((await store.current())?.release.releaseId, releaseId)
})
