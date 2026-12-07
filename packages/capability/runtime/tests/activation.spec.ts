import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ActivationStore } from '../src/activation.ts'

/**
 * 造一个临时激活根。
 * @returns 目录。
 */
async function makeRoot(): Promise<string> {
  return await mkdtemp(join(tmpdir(), 'capability-activation-'))
}

/**
 * 构造一个会话级激活输入。
 * @param capabilityId - 能力 id。
 * @param target - 会话 id。
 * @returns 输入。
 */
function conversationInput(capabilityId: string, target: string) {
  return {
    capabilityId,
    packageHash: `hash-${capabilityId}`,
    scope: 'conversation' as const,
    target,
    createdBy: 'user' as const,
  }
}

test('activate writes a conversation activation and survives reload', async () => {
  const root = await makeRoot()
  try {
    const store = new ActivationStore({ root })
    const record = await store.activate(conversationInput('acme.focus', 's1'))
    assert.equal(record.status, 'active')
    assert.equal(record.scope, 'conversation')
    assert.equal(record.target, 's1')
    assert.equal(record.stateNamespace, 'acme.focus@conversation:s1')

    const reloaded = new ActivationStore({ root })
    const list = await reloaded.list({ scope: 'conversation', target: 's1' })
    assert.equal(list.length, 1)
    assert.equal(list[0]?.id, record.id)
    const raw = JSON.parse(await readFile(join(root, 'activations.json'), 'utf8')) as { schemaVersion: number }
    assert.equal(raw.schemaVersion, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('activating the same capability twice on one target fails explicitly', async () => {
  const root = await makeRoot()
  try {
    const store = new ActivationStore({ root })
    await store.activate(conversationInput('acme.focus', 's1'))
    await assert.rejects(
      () => store.activate(conversationInput('acme.focus', 's1')),
      /already active/,
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('preview is not active; promote replaces the active record and keeps history', async () => {
  const root = await makeRoot()
  try {
    const store = new ActivationStore({ root })
    const first = await store.activate(conversationInput('acme.focus', 's1'))
    const preview = await store.preview({
      ...conversationInput('acme.focus', 's1'),
      packageHash: 'hash-v2',
    })
    assert.equal(preview.status, 'preview')
    assert.deepEqual((await store.list({ target: 's1', status: 'active' })).map((entry) => entry.id), [first.id])

    const promoted = await store.promote(preview.id)
    assert.equal(promoted.status, 'active')
    assert.equal(promoted.previousId, first.id)
    const active = await store.list({ target: 's1', status: 'active' })
    assert.deepEqual(active.map((entry) => entry.id), [preview.id])
    const history = await store.history()
    assert.equal(history.length, 2)
    assert.equal(history.find((entry) => entry.id === first.id)?.status, 'inactive')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('remove keeps the record as inactive history', async () => {
  const root = await makeRoot()
  try {
    const store = new ActivationStore({ root })
    const record = await store.activate(conversationInput('acme.focus', 's1'))
    const removed = await store.remove(record.id)
    assert.equal(removed.status, 'inactive')
    assert.deepEqual(await store.list({ status: 'active' }), [])
    assert.equal((await store.history()).length, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('fork copies only active conversation activations and does not duplicate', async () => {
  const root = await makeRoot()
  try {
    const store = new ActivationStore({ root })
    await store.activate(conversationInput('acme.focus', 's1'))
    await store.activate({
      capabilityId: 'acme.home',
      packageHash: 'hash-home',
      scope: 'home',
      target: 'local',
      createdBy: 'user',
    })
    const copied = await store.forkConversation('s1', 's2')
    assert.equal(copied.length, 1)
    assert.equal(copied[0]?.capabilityId, 'acme.focus')
    assert.equal(copied[0]?.target, 's2')
    assert.equal(copied[0]?.stateNamespace, 'acme.focus@conversation:s2')

    const again = await store.forkConversation('s1', 's2')
    assert.equal(again.length, 0)
    assert.equal((await store.list({ scope: 'conversation', target: 's2' })).length, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('deleteConversation deactivates its activations and keeps them in history', async () => {
  const root = await makeRoot()
  try {
    const store = new ActivationStore({ root })
    await store.activate(conversationInput('acme.focus', 's1'))
    await store.activate(conversationInput('acme.notes', 's1'))
    const changed = await store.deleteConversation('s1')
    assert.equal(changed.length, 2)
    assert.deepEqual(await store.list({ scope: 'conversation', target: 's1', status: 'active' }), [])
    assert.equal((await store.history()).length, 2)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('rollback restores the previous active record and keeps the current in history', async () => {
  const root = await makeRoot()
  try {
    const store = new ActivationStore({ root })
    const first = await store.activate(conversationInput('acme.focus', 's1'))
    const preview = await store.preview({ ...conversationInput('acme.focus', 's1'), packageHash: 'hash-v2' })
    await store.promote(preview.id)
    const restored = await store.rollback(preview.id)
    assert.equal(restored.id, first.id)
    assert.equal(restored.status, 'active')
    assert.deepEqual((await store.list({ status: 'active' })).map((entry) => entry.id), [first.id])
    assert.equal((await store.history()).find((entry) => entry.id === preview.id)?.status, 'inactive')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('persist failure leaves memory unchanged', async () => {
  const root = await makeRoot()
  try {
    const store = new ActivationStore({ root })
    await store.ready()
    await mkdir(join(root, 'activations.json.tmp'), { recursive: true })
    await assert.rejects(() => store.activate(conversationInput('acme.focus', 's1')))
    assert.deepEqual(await store.list(), [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('fork does not copy previousId across conversations', async () => {
  const root = await makeRoot()
  try {
    const store = new ActivationStore({ root })
    const first = await store.activate(conversationInput('acme.focus', 's1'))
    const preview = await store.preview({ ...conversationInput('acme.focus', 's1'), packageHash: 'hash-v2' })
    await store.promote(preview.id)
    const copied = await store.forkConversation('s1', 's2')
    assert.equal(copied.length, 1)
    assert.equal(copied[0]?.previousId, undefined)
    await assert.rejects(() => store.rollback(copied[0]!.id), /no previous activation/)
    const active = await store.list({ scope: 'conversation', status: 'active' })
    assert.equal(active.filter((entry) => entry.scope === 'conversation' && entry.target === 's1' && entry.capabilityId === 'acme.focus').length, 1)
    assert.equal((await store.get(first.id))?.status, 'inactive')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('corrupt activation file fails instead of being treated as empty', async () => {
  const root = await makeRoot()
  try {
    await writeFile(join(root, 'activations.json'), '{not json', 'utf8')
    const store = new ActivationStore({ root })
    await assert.rejects(() => store.history(), /not valid JSON/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
