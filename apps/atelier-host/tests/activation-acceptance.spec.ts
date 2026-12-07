import assert from 'node:assert/strict'
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { startAtelierHost } from '../src/server.ts'

/**
 * 造一个临时 home。
 * @returns 目录。
 */
async function makeHome(): Promise<string> {
  return await mkdtemp(join(tmpdir(), 'atelier-activation-'))
}

/**
 * 发一个 JSON 请求。
 * @param url - 地址。
 * @param method - 方法。
 * @param body - 可选 JSON。
 * @returns 状态与解析后的响应。
 */
async function jsonRequest(url: string, method: string, body?: unknown): Promise<{ status: number; value: unknown }> {
  const response = await fetch(url, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await response.text()
  return { status: response.status, value: text === '' ? undefined : JSON.parse(text) as unknown }
}

test('preview activation writes to an isolated state namespace and promote starts live clean', async () => {
  const home = await makeHome()
  const capabilityDir = join(home, 'capabilities', 'notes')
  await mkdir(capabilityDir, { recursive: true })
  await writeFile(join(capabilityDir, 'manifest.json'), JSON.stringify({
    id: 'acme.notes',
    version: '1.0.0',
    capabilityApi: 1,
    title: '笔记',
    description: '记笔记',
    permissions: ['state:session'],
    actions: [
      {
        id: 'acme.notes.add',
        title: '记一条',
        description: '记一条笔记',
        examples: ['记一下'],
        input: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
        authority: ['user'],
        confirmation: 'none',
        effects: ['write-state', 'read'],
        timeoutMs: 5000,
        undo: { action: 'acme.notes.clear' },
        stateWrite: { mode: 'replace' },
      },
      {
        id: 'acme.notes.clear',
        title: '清空',
        description: '清空笔记',
        examples: ['清空笔记'],
        input: { type: 'object', properties: {}, required: [], additionalProperties: false },
        authority: ['user'],
        confirmation: 'none',
        effects: ['write-state'],
        timeoutMs: 5000,
        undo: { action: 'acme.notes.add' },
        stateWrite: { mode: 'replace' },
      },
      {
        id: 'acme.notes.publish',
        title: '发布',
        description: '发布笔记',
        examples: ['发布笔记'],
        input: { type: 'object', properties: {}, required: [], additionalProperties: false },
        authority: ['user'],
        confirmation: 'required',
        confirmationMessage: '发布后不可撤销',
        effects: ['external'],
        timeoutMs: 5000,
      },
    ],
    state: {
      schema: { type: 'object', properties: { items: { type: 'array' } }, required: ['items'], additionalProperties: false },
      scope: 'session',
      onUninstall: 'keep',
      onSessionDelete: 'delete',
    },
  }), 'utf8')
  await writeFile(join(capabilityDir, 'server.mjs'), `
export const actions = {
  'acme.notes.add': async (ctx, args) => ({ receipt: '记下了', state: { items: [...(ctx.state.read()?.items ?? []), args.text] } }),
  'acme.notes.clear': async () => ({ receipt: '清空了', state: { items: [] } }),
  'acme.notes.publish': async () => ({ receipt: '发布了' }),
}
`, 'utf8')
  const host = await startAtelierHost({ port: 0, home })
  try {
    const previewResponse = await jsonRequest(`${host.url}/api/atelier/activations`, 'POST', {
      capabilityId: 'acme.notes',
      scope: 'conversation',
      preview: true,
    })
    assert.equal(previewResponse.status, 200)
    const previewId = (previewResponse.value as { activation: { id: string } }).activation.id

    const previewAction = await jsonRequest(`${host.url}/api/atelier/action`, 'POST', {
      actionId: 'acme.notes.add',
      args: { text: 'preview-only' },
      activationId: previewId,
    })
    assert.equal(previewAction.status, 200)
    assert.equal((previewAction.value as { status: string }).status, 'done')

    const forbidden = await jsonRequest(`${host.url}/api/atelier/action`, 'POST', {
      actionId: 'acme.notes.publish',
      args: {},
      activationId: previewId,
    })
    assert.equal(forbidden.status, 200)
    assert.equal((forbidden.value as { status: string; error?: { code?: string } }).status, 'failed')
    assert.equal((forbidden.value as { error?: { code?: string } }).error?.code, 'preview-forbidden-effect')

    const promoted = await jsonRequest(`${host.url}/api/atelier/activations/${previewId}/promote`, 'POST', {})
    assert.equal(promoted.status, 200)
    const liveAction = await jsonRequest(`${host.url}/api/atelier/action`, 'POST', {
      actionId: 'acme.notes.add',
      args: { text: 'live' },
    })
    assert.equal(liveAction.status, 200)
    assert.equal((liveAction.value as { status: string; stateVersion?: number }).stateVersion, 1)
  } finally {
    await host.close()
    await rm(home, { recursive: true, force: true })
  }
})

test('activation API gates actions by conversation scope and keeps history', async () => {
  const home = await makeHome()
  const host = await startAtelierHost({ port: 0, home })
  try {
    const catalog = await jsonRequest(`${host.url}/api/atelier/catalog`, 'GET')
    assert.equal(catalog.status, 200)
    assert.ok(Array.isArray((catalog.value as { capabilities?: unknown }).capabilities))

    const action = { actionId: 'harness.session.list', args: {} }
    const before = await jsonRequest(`${host.url}/api/atelier/action`, 'POST', action)
    assert.equal(before.status, 403)

    const activated = await jsonRequest(`${host.url}/api/atelier/activations`, 'POST', {
      capabilityId: 'harness.session',
      scope: 'conversation',
    })
    assert.equal(activated.status, 200)
    const activation = (activated.value as { activation: { id: string; target: string; status: string } }).activation
    assert.equal(activation.status, 'active')
    assert.equal(activation.target, host.sessionId)

    const after = await jsonRequest(`${host.url}/api/atelier/action`, 'POST', action)
    assert.equal(after.status, 200)
    assert.equal((after.value as { status: string }).status, 'done')

    const preview = await jsonRequest(`${host.url}/api/atelier/activations`, 'POST', {
      capabilityId: 'harness.session',
      scope: 'conversation',
      preview: true,
    })
    assert.equal(preview.status, 200)
    const previewId = (preview.value as { activation: { id: string } }).activation.id
    const promoted = await jsonRequest(`${host.url}/api/atelier/activations/${previewId}/promote`, 'POST', {})
    assert.equal(promoted.status, 200)
    assert.equal((promoted.value as { activation: { previousId?: string } }).activation.previousId, activation.id)

    const rolledBack = await jsonRequest(`${host.url}/api/atelier/activations/${previewId}/rollback`, 'POST', {})
    assert.equal(rolledBack.status, 200)
    assert.equal((rolledBack.value as { activation: { id: string } }).activation.id, activation.id)

    const removed = await jsonRequest(`${host.url}/api/atelier/activations/${activation.id}/remove`, 'POST', {})
    assert.equal(removed.status, 200)
    assert.equal((removed.value as { activation: { status: string } }).activation.status, 'inactive')

    const blocked = await jsonRequest(`${host.url}/api/atelier/action`, 'POST', action)
    assert.equal(blocked.status, 403)

    const history = await jsonRequest(`${host.url}/api/atelier/activations/history?scope=conversation`, 'GET')
    assert.equal(history.status, 200)
    assert.equal((history.value as { activations: readonly unknown[] }).activations.length, 2)
  } finally {
    await host.close()
    await rm(home, { recursive: true, force: true })
  }
})

test('deactivating an activation invalidates pending destructive confirmation', async () => {
  const home = await makeHome()
  const host = await startAtelierHost({ port: 0, home })
  try {
    const activated = await jsonRequest(`${host.url}/api/atelier/activations`, 'POST', {
      capabilityId: 'harness.session',
      scope: 'conversation',
    })
    const activationId = (activated.value as { activation: { id: string } }).activation.id
    const pending = await jsonRequest(`${host.url}/api/atelier/action`, 'POST', {
      actionId: 'harness.session.clear',
      args: {},
      activationId,
    })
    assert.equal(pending.status, 200)
    const token = (pending.value as { confirmation?: { token?: string } }).confirmation?.token
    assert.ok(token)
    const removed = await jsonRequest(`${host.url}/api/atelier/activations/${activationId}/remove`, 'POST', {})
    assert.equal(removed.status, 200)
    const confirmed = await jsonRequest(`${host.url}/api/atelier/confirm`, 'POST', { token })
    assert.equal(confirmed.status, 200)
    assert.equal((confirmed.value as { status: string }).status, 'failed')
  } finally {
    await host.close()
    await rm(home, { recursive: true, force: true })
  }
})
