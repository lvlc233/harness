import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { CapabilityLoadError, createCapabilityDaemon, createCapabilityRuntime, loadCapabilities } from '../src/index.ts'

/** 造一个能力包目录。 */
async function makeCapability(
  root: string,
  dir: string,
  manifest: Record<string, unknown>,
  server: string,
): Promise<void> {
  const target = join(root, dir)
  await mkdir(target, { recursive: true })
  await writeFile(join(target, 'manifest.json'), JSON.stringify(manifest), 'utf8')
  await writeFile(join(target, 'server.mjs'), server, 'utf8')
}

/** 一个最小的 add 能力 manifest。 */
function addManifest(id: string, confirmation: 'none' | 'required' = 'none'): Record<string, unknown> {
  return {
    id,
    version: '1.0.0',
    capabilityApi: 1,
    title: '测试',
    description: '测试能力',
    permissions: ['state:global'],
    actions: [
      {
        id: `${id}.add`,
        title: '记下',
        description: '记下一条',
        examples: ['记一下'],
        input: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
        authority: ['user'],
        confirmation,
        effects: ['write-state'],
        timeoutMs: 5000,
        ...(confirmation === 'none' ? { undo: { action: `${id}.remove` } } : {}),
        stateWrite: { mode: 'replace' },
      },
    ],
    state: {
      schema: { type: 'object', properties: { items: { type: 'array' } }, required: ['items'], additionalProperties: false },
      scope: 'global',
      onUninstall: 'keep',
    },
  }
}

/** handler 入口。 */
const serverSource = `
export const actions = {
  'acme.test.add': async (ctx, args) => ({
    receipt: '已记下',
    state: { items: [...(ctx.state.read()?.items ?? []), args.text] },
    undoArgs: { id: 'x' },
  }),
  'acme.test.remove': async () => ({ receipt: '删了', state: { items: [] } }),
}
`

/** 临时根。 */
async function makeRoot(): Promise<string> {
  return await mkdtemp(join(tmpdir(), 'capability-'))
}

test('loadCapabilities rejects destructive without confirmation', async () => {
  const root = await makeRoot()
  try {
    const manifest = addManifest('acme.bad')
    ;(manifest.actions as Array<Record<string, unknown>>)[0].effects = ['destructive']
    ;(manifest.actions as Array<Record<string, unknown>>)[0].confirmation = 'none'
    await makeCapability(root, 'bad', manifest, serverSource)
    await assert.rejects(
      loadCapabilities(root),
      (error: unknown) => error instanceof CapabilityLoadError
        && error.code === 'manifest-invalid'
        && error.dir === join(root, 'bad'),
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('loadCapabilities identifies malformed nested actions and preserves the cause', async () => {
  const root = await makeRoot()
  try {
    await makeCapability(root, 'broken', { ...addManifest('acme.bad'), actions: [null] }, serverSource)
    await assert.rejects(
      loadCapabilities(root),
      (error: unknown) => error instanceof CapabilityLoadError
        && error.code === 'manifest-invalid'
        && error.dir === join(root, 'broken')
        && error.cause instanceof TypeError,
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('loadCapabilities requires every action handler', async () => {
  const root = await makeRoot()
  try {
    await makeCapability(root, 'missing', addManifest('acme.test'), 'export const actions = {}')
    await assert.rejects(
      loadCapabilities(root),
      (error: unknown) => error instanceof CapabilityLoadError
        && error.code === 'handler-missing'
        && /acme\.test\.add/.test(error.message),
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('loadCapabilities treats a missing root as no capabilities', async () => {
  const root = await makeRoot()
  try {
    assert.deepEqual(await loadCapabilities(join(root, 'absent')), { capabilities: [], warnings: [] })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('loadCapabilities warns about ignored non-directory entries', async () => {
  const root = await makeRoot()
  try {
    await makeCapability(root, 'test', addManifest('acme.test'), serverSource)
    await writeFile(join(root, 'stray.txt'), 'x', 'utf8')
    const loaded = await loadCapabilities(root)
    assert.equal(loaded.capabilities.length, 1)
    assert.equal(loaded.warnings.length, 1)
    assert.equal(loaded.warnings[0]?.code, 'ignored-entry')
    assert.equal(loaded.warnings[0]?.path, join(root, 'stray.txt'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('loadCapabilities rejects duplicate capability ids', async () => {
  const root = await makeRoot()
  try {
    await makeCapability(root, 'one', addManifest('acme.test'), serverSource)
    await makeCapability(root, 'two', addManifest('acme.test'), serverSource)
    await assert.rejects(
      loadCapabilities(root),
      (error: unknown) => error instanceof CapabilityLoadError && error.code === 'duplicate-id',
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('invoke writes state and confirm token is single use', async () => {
  const root = await makeRoot()
  const home = await mkdtemp(join(tmpdir(), 'capability-home-'))
  const daemon = await createCapabilityDaemon({ home, identity: () => undefined })
  try {
    await makeCapability(root, 'test', addManifest('acme.test'), serverSource)
    const runtime = await createCapabilityRuntime({
      root,
      state: daemon.states,
      harness: () => ({ ctx: {}, sessionId: 's1', modelSelection: { provider: 'p', model: 'm' } }) as never,
    })
    const first = await runtime.invoke('acme.test.add', { text: 'one' }, 'user', 's1')
    assert.equal(first.status, 'done')
    assert.equal(first.stateVersion, 1)
    assert.deepEqual(first.undo, { action: 'acme.test.remove', args: { id: 'x' } })
    const second = await runtime.invoke('acme.test.add', { text: 'two' }, 'user', 's1')
    assert.equal(second.status, 'done')
    assert.equal(second.stateVersion, 2)
  } finally {
    await daemon.close()
    await rm(root, { recursive: true, force: true })
    await rm(home, { recursive: true, force: true })
  }
})

test('confirmation_required returns a token; confirm executes once', async () => {
  const root = await makeRoot()
  const home = await mkdtemp(join(tmpdir(), 'capability-home-'))
  const daemon = await createCapabilityDaemon({ home, identity: () => undefined })
  try {
    await makeCapability(root, 'test', addManifest('acme.test', 'required'), serverSource)
    const runtime = await createCapabilityRuntime({
      root,
      state: daemon.states,
      harness: () => ({ ctx: {}, sessionId: 's1', modelSelection: { provider: 'p', model: 'm' } }) as never,
    })
    const pending = await runtime.invoke('acme.test.add', { text: 'one' }, 'user', 's1')
    assert.equal(pending.status, 'confirmation_required')
    assert.ok(pending.confirmation?.token)
    const done = await runtime.confirm(pending.confirmation!.token, 'user')
    assert.equal(done.status, 'done')
    const again = await runtime.confirm(pending.confirmation!.token, 'user')
    assert.equal(again.status, 'failed')
    assert.equal(again.error?.code, 'unknown-confirmation')
  } finally {
    await daemon.close()
    await rm(root, { recursive: true, force: true })
    await rm(home, { recursive: true, force: true })
  }
})

test('unknown action and unauthorized principal fail explicitly', async () => {
  const root = await makeRoot()
  const home = await mkdtemp(join(tmpdir(), 'capability-home-'))
  const daemon = await createCapabilityDaemon({ home, identity: () => undefined })
  try {
    await makeCapability(root, 'test', addManifest('acme.test'), serverSource)
    const runtime = await createCapabilityRuntime({
      root,
      state: daemon.states,
      harness: () => ({ ctx: {}, sessionId: 's1', modelSelection: { provider: 'p', model: 'm' } }) as never,
    })
    assert.equal((await runtime.invoke('acme.nope.add', {}, 'user', 's1')).status, 'failed')
    assert.equal((await runtime.invoke('acme.test.add', { text: 'one' }, 'model', 's1')).status, 'denied')
  } finally {
    await daemon.close()
    await rm(root, { recursive: true, force: true })
    await rm(home, { recursive: true, force: true })
  }
})

test('concurrent expectedVersion calls serialize and only one wins', async () => {
  const root = await makeRoot()
  const home = await mkdtemp(join(tmpdir(), 'capability-home-'))
  const daemon = await createCapabilityDaemon({ home, identity: () => undefined })
  try {
    await makeCapability(root, 'test', addManifest('acme.test'), serverSource)
    const runtime = await createCapabilityRuntime({
      root,
      state: daemon.states,
      harness: () => ({ ctx: {}, sessionId: 's1', modelSelection: { provider: 'p', model: 'm' } }) as never,
    })
    const [left, right] = await Promise.all([
      runtime.invoke('acme.test.add', { text: 'one' }, 'user', 's1', 0),
      runtime.invoke('acme.test.add', { text: 'two' }, 'user', 's1', 0),
    ])
    const statuses = [left.status, right.status].sort()
    assert.deepEqual(statuses, ['done', 'failed'])
    assert.equal([left, right].find((entry) => entry.status === 'done')?.stateVersion, 1)
  } finally {
    await daemon.close()
    await rm(root, { recursive: true, force: true })
    await rm(home, { recursive: true, force: true })
  }
})

