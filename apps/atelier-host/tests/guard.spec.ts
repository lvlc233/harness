import assert from 'node:assert/strict'
import type { IncomingMessage } from 'node:http'
import test from 'node:test'
import { guardRequest } from '../src/guard.ts'

/** 造一个最小请求。 */
function request(options: { host?: string; origin?: string; site?: string; method?: string; contentType?: string }): IncomingMessage {
  return {
    method: options.method ?? 'GET',
    headers: {
      ...(options.host === undefined ? {} : { host: options.host }),
      ...(options.origin === undefined ? {} : { origin: options.origin }),
      ...(options.site === undefined ? {} : { 'sec-fetch-site': options.site }),
      ...(options.contentType === undefined ? {} : { 'content-type': options.contentType }),
    },
  } as unknown as IncomingMessage
}

test('allows loopback same-origin JSON write', () => {
  assert.deepEqual(guardRequest(request({
    host: '127.0.0.1:4175',
    origin: 'http://127.0.0.1:4175',
    site: 'same-origin',
    method: 'POST',
    contentType: 'application/json',
  })), { ok: true })
})

test('rejects non-loopback Host (DNS rebinding)', () => {
  const result = guardRequest(request({ host: 'evil.com', method: 'GET' }))
  assert.equal(result.ok, false)
  if (!result.ok) assert.equal(result.status, 403)
})

test('rejects cross-site Origin', () => {
  const result = guardRequest(request({
    host: '127.0.0.1:4175',
    origin: 'https://evil.com',
    site: 'cross-site',
    method: 'POST',
    contentType: 'application/json',
  }))
  assert.equal(result.ok, false)
  assert.equal(result.status, 403)
})

test('allows DELETE without content-type', () => {
  assert.deepEqual(guardRequest(request({
    host: '127.0.0.1:4175',
    method: 'DELETE',
  })), { ok: true })
})

test('rejects non-JSON state-changing request', () => {
  const result = guardRequest(request({
    host: '127.0.0.1:4175',
    method: 'POST',
    contentType: 'text/plain',
  }))
  assert.equal(result.ok, false)
  assert.equal(result.status, 415)
})
