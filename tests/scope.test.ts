import assert from "node:assert/strict"
import test from "node:test"
import { Context } from "cordis"
import { createScope, scopeOf } from "../src/scope/index.ts"

test("作用域：注册计数决定活动，撤销后不再活动", () => {
  const root = new Context()
  const scope = createScope(root, "agent-1", "agent")
  assert.equal(scopeOf(scope.ctx), scope)
  assert.equal(scope.active, false)
  const off = scope.track()
  assert.equal(scope.active, true)
  off()
  assert.equal(scope.active, false)
})

test("作用域：父域看得见子域的活动，子域销毁不影响父域", () => {
  const root = new Context()
  const scope = createScope(root, "agent-2")
  const child = scope.createChild("agent-2:sub")
  const stop = child.track()
  assert.equal(scope.active, true)
  child.dispose()
  assert.equal(stop(), false)
  assert.equal(scope.active, false)
  assert.equal(child.ctx !== scope.ctx, true)
})

test("作用域：父域销毁时子域和登记动作按顺序撤掉", () => {
  const root = new Context()
  const scope = createScope(root, "agent-3")
  const order: string[] = []
  scope.onDispose(() => {
    order.push("parent")
  })
  const child = scope.createChild("agent-3:sub")
  child.onDispose(() => {
    order.push("child")
  })
  child.track()
  scope.dispose()
  assert.deepEqual(order, ["child", "parent"])
  assert.equal(scope.active, false)
  assert.throws(() => scope.track(), /已销毁/)
  assert.throws(() => scope.createChild("next"), /已销毁/)
})
