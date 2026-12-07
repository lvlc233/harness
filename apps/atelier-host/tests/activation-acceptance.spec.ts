import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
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
