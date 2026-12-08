import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createFileDataPlane, DataPlaneError } from '../src/index.ts'

/** 临时根目录。 */
async function makeRoot(): Promise<string> {
  return await mkdtemp(join(tmpdir(), 'release-data-'))
}

/**
 * 断言数据面以指定分类失败。
 * @param run - 调用。
 * @param code - 期望的 code。
 */
async function rejectsWithCode(run: () => Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(run, (error: unknown) => {
    assert.ok(error instanceof DataPlaneError, `expected DataPlaneError, got ${String(error)}`)
    assert.equal(error.code, code)
    return true
  })
}

test('settings 不能被声明进快照范围', async () => {
  const root = await makeRoot()
  await mkdir(join(root, 'data', 'settings'), { recursive: true })
  assert.throws(
    () => createFileDataPlane({ dataRoot: join(root, 'data'), snapshotRoot: join(root, 'snapshots'), include: ['settings'] }),
    (error: unknown) => error instanceof DataPlaneError && error.code === 'settings-in-snapshot',
  )
  assert.throws(
    () =>
      createFileDataPlane({
        dataRoot: join(root, 'data'),
        snapshotRoot: join(root, 'snapshots'),
        include: ['sessions/settings.json'],
      }),
    (error: unknown) => error instanceof DataPlaneError && error.code === 'settings-in-snapshot',
  )
})

test('快照与恢复：内容寻址、幂等、恢复后数据回到快照', async () => {
  const root = await makeRoot()
  const dataRoot = join(root, 'data')
  const snapshotRoot = join(root, 'snapshots')
  await mkdir(join(dataRoot, 'sessions'), { recursive: true })
  await mkdir(join(dataRoot, 'capability-state'), { recursive: true })
  await writeFile(join(dataRoot, 'sessions', 's1.json'), '{"turn":1}', 'utf8')
  await writeFile(join(dataRoot, 'capability-state', 'notes.json'), '{"items":[]}', 'utf8')
  const plane = createFileDataPlane({ dataRoot, snapshotRoot, include: ['sessions', 'capability-state'] })

  const first = await plane.snapshot({ releaseId: 'r1', schemaHash: 'schema:a' })
  const second = await plane.snapshot({ releaseId: 'r1', schemaHash: 'schema:a' })
  assert.equal(second.id, first.id)
  assert.equal(first.files.length, 2)
  assert.equal(first.bytes, Buffer.byteLength('{"turn":1}') + Buffer.byteLength('{"items":[]}'))

  await writeFile(join(dataRoot, 'sessions', 's1.json'), '{"turn":2}', 'utf8')
  await writeFile(join(dataRoot, 'sessions', 's2.json'), '{"turn":3}', 'utf8')
  await plane.restore(first.id)
  assert.equal(await readFile(join(dataRoot, 'sessions', 's1.json'), 'utf8'), '{"turn":1}')
  await assert.rejects(readFile(join(dataRoot, 'sessions', 's2.json'), 'utf8'))
  assert.equal(await readFile(join(dataRoot, 'capability-state', 'notes.json'), 'utf8'), '{"items":[]}')
})

test('快照文件被改过：恢复整份拒绝，数据不动', async () => {
  const root = await makeRoot()
  const dataRoot = join(root, 'data')
  const snapshotRoot = join(root, 'snapshots')
  await mkdir(join(dataRoot, 'sessions'), { recursive: true })
  await writeFile(join(dataRoot, 'sessions', 's1.json'), '{"turn":1}', 'utf8')
  const plane = createFileDataPlane({ dataRoot, snapshotRoot, include: ['sessions'] })
  const snapshot = await plane.snapshot({ releaseId: 'r1', schemaHash: 'schema:a' })
  await writeFile(join(dataRoot, 'sessions', 's1.json'), '{"turn":2}', 'utf8')
  await writeFile(join(snapshotRoot, snapshot.id, 'files', 'sessions', 's1.json'), '{"turn":9}', 'utf8')
  await rejectsWithCode(() => plane.restore(snapshot.id), 'snapshot-corrupt')
  assert.equal(await readFile(join(dataRoot, 'sessions', 's1.json'), 'utf8'), '{"turn":2}')
})

test('声明的数据路径不存在：快照明确失败', async () => {
  const root = await makeRoot()
  await mkdir(join(root, 'data'), { recursive: true })
  const plane = createFileDataPlane({ dataRoot: join(root, 'data'), snapshotRoot: join(root, 'snapshots'), include: ['sessions'] })
  await rejectsWithCode(() => plane.snapshot({ releaseId: 'r1', schemaHash: 'schema:a' }), 'data-source-missing')
})

test('读一份不存在的快照：read 返回 undefined，restore 明确失败', async () => {
  const root = await makeRoot()
  await mkdir(join(root, 'data', 'sessions'), { recursive: true })
  const plane = createFileDataPlane({ dataRoot: join(root, 'data'), snapshotRoot: join(root, 'snapshots'), include: ['sessions'] })
  assert.equal(await plane.read('a'.repeat(64)), undefined)
  await rejectsWithCode(() => plane.restore('a'.repeat(64)), 'snapshot-missing')
})
