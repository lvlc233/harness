import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ReleaseStore } from '../src/release.ts'

/**
 * 造一个临时 release 根与产物。
 * @returns 根与源目录。
 */
async function makeRoots(): Promise<{ root: string; source: string }> {
  const root = await mkdtemp(join(tmpdir(), 'release-store-'))
  const source = join(root, 'source')
  await mkdir(source, { recursive: true })
  await writeFile(join(source, 'index.html'), 'v1', 'utf8')
  return { root, source }
}

test('stage -> activate -> rollback keeps a previous release', async () => {
  const { root, source } = await makeRoots()
  try {
    const store = new ReleaseStore({ root: join(root, 'releases-data') })
    await store.ready()
    const v1 = await store.stage(source, 1)
    assert.equal(v1.status, 'staged')
    await store.activate(v1.id, async () => {})
    const active = await store.current()
    assert.equal(active?.id, v1.id)

    await writeFile(join(source, 'index.html'), 'v2', 'utf8')
    const v2 = await store.stage(source, 1)
    assert.notEqual(v2.id, v1.id)
    await store.activate(v2.id, async () => {})
    assert.equal((await store.current())?.id, v2.id)
    assert.equal((await store.list()).find((record) => record.id === v1.id)?.status, 'inactive')

    const restored = await store.rollback()
    assert.equal(restored.id, v1.id)
    assert.equal((await store.current())?.id, v1.id)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('health failure does not move current', async () => {
  const { root, source } = await makeRoots()
  try {
    const store = new ReleaseStore({ root: join(root, 'releases-data') })
    await store.ready()
    const v1 = await store.stage(source, 1)
    await store.activate(v1.id, async () => {})
    await writeFile(join(source, 'index.html'), 'v2', 'utf8')
    const v2 = await store.stage(source, 1)
    await assert.rejects(() => store.activate(v2.id, async () => { throw new Error('health failed') }), /health failed/)
    assert.equal((await store.current())?.id, v1.id)
    assert.equal((await store.list()).find((record) => record.id === v2.id)?.status, 'staged')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('schema change cannot activate without a data snapshot', async () => {
  const { root, source } = await makeRoots()
  try {
    const store = new ReleaseStore({ root: join(root, 'releases-data') })
    await store.ready()
    const v1 = await store.stage(source, 1)
    await store.activate(v1.id, async () => {})
    await writeFile(join(source, 'index.html'), 'v2', 'utf8')
    const v2 = await store.stage(source, 2)
    await assert.rejects(() => store.activate(v2.id, async () => {}), /data snapshot is required/)
    assert.equal((await store.current())?.id, v1.id)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
