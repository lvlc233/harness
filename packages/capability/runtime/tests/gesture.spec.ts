import assert from 'node:assert/strict'
import test from 'node:test'
import { CapabilityHostError, argsHashOf, createGestureStore } from '../src/index.ts'

/** 可手调时钟。 */
interface Clock {
  current: number
}

/**
 * 造一个凭证库。
 * @param clock - 时钟。
 * @returns 存储。
 */
function storeOf(clock: Clock) {
  return createGestureStore({ now: () => clock.current, ttlMs: 1_000 })
}

/**
 * 断言调用以指定错误码失败。
 * @param run - 调用。
 * @param code - 错误码。
 */
function rejectsWithCode(run: () => unknown, code: string): void {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof CapabilityHostError, `expected CapabilityHostError, got ${String(error)}`)
    assert.equal(error.code, code)
    return true
  })
}

test('a keep gesture is bound to record, activation and one use', () => {
  const clock: Clock = { current: 1_000 }
  const store = storeOf(clock)
  const issued = store.issue({ kind: 'keep', actor: 'user', recordId: 'record-a', activationId: 'activation-a' })
  assert.equal(issued.kind, 'keep')
  assert.equal(issued.expiresAt, 2_000)
  const consumed = store.consume(issued.token, { kind: 'keep', activationId: 'activation-a', recordId: 'record-a' })
  assert.equal(consumed.activationId, 'activation-a')
  // 一次性：重放是同一次手势的第二次使用，明确失败。
  rejectsWithCode(
    () => store.consume(issued.token, { kind: 'keep', activationId: 'activation-a' }),
    'gesture-required',
  )
})

test('a gesture token cannot be reused across activations, records or kinds', () => {
  const clock: Clock = { current: 1_000 }
  const store = storeOf(clock)
  const issued = store.issue({ kind: 'keep', actor: 'user', recordId: 'record-a', activationId: 'activation-a' })
  rejectsWithCode(
    () => store.consume(issued.token, { kind: 'keep', activationId: 'activation-b' }),
    'gesture-activation-mismatch',
  )
  rejectsWithCode(
    () => store.consume(issued.token, { kind: 'keep', recordId: 'record-b' }),
    'gesture-record-mismatch',
  )
  rejectsWithCode(
    () => store.consume(issued.token, { kind: 'confirm', activationId: 'activation-a' }),
    'gesture-kind-mismatch',
  )
  // 绑定不符不烧 token：正确用法仍然可用。
  store.consume(issued.token, { kind: 'keep', activationId: 'activation-a' })
})

test('gesture tokens expire and only user gestures can be signed', () => {
  const clock: Clock = { current: 1_000 }
  const store = storeOf(clock)
  const issued = store.issue({ kind: 'keep', actor: 'user', recordId: 'record-a', activationId: 'activation-a' })
  clock.current = 2_001
  rejectsWithCode(
    () => store.consume(issued.token, { kind: 'keep', activationId: 'activation-a' }),
    'gesture-expired',
  )
  assert.equal(store.size(), 0)
  rejectsWithCode(
    () => store.issue({ kind: 'keep', actor: 'agent', recordId: 'record-a', activationId: 'activation-a' }),
    'keep-requires-user',
  )
})

test('a confirm gesture pins the pending action arguments', () => {
  const clock: Clock = { current: 1_000 }
  const store = storeOf(clock)
  const argsHash = argsHashOf({ id: 'note-1' })
  const issued = store.issue({
    kind: 'confirm',
    actor: 'user',
    recordId: 'record-a',
    activationId: 'activation-a',
    actionId: 'harness.notes.remove',
    argsHash,
    promptToken: 'prompt-a',
  })
  rejectsWithCode(
    () => store.consume(issued.token, {
      kind: 'confirm',
      activationId: 'activation-a',
      actionId: 'harness.notes.add',
      argsHash,
    }),
    'gesture-action-mismatch',
  )
  rejectsWithCode(
    () => store.consume(issued.token, {
      kind: 'confirm',
      activationId: 'activation-a',
      actionId: 'harness.notes.remove',
      argsHash: argsHashOf({ id: 'note-2' }),
    }),
    'gesture-args-mismatch',
  )
  const consumed = store.consume(issued.token, {
    kind: 'confirm',
    activationId: 'activation-a',
    actionId: 'harness.notes.remove',
    argsHash,
  })
  assert.equal(consumed.promptToken, 'prompt-a')
})

test('args hashing is canonical regardless of key order', () => {
  assert.equal(argsHashOf({ a: 1, b: { c: 2, d: 3 } }), argsHashOf({ b: { d: 3, c: 2 }, a: 1 }))
  assert.notEqual(argsHashOf({ a: 1 }), argsHashOf({ a: 2 }))
  // JSON 里不会出现 undefined，序列化时按缺失键处理。
  assert.equal(argsHashOf({ a: undefined as never }), argsHashOf({}))
})
