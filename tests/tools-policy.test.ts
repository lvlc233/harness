import assert from "node:assert/strict"
import test from "node:test"
import { ToolRegistry } from "../src/tools/index.ts"
import { toolCallId } from "../src/ids/index.ts"

const definition = {
  name: "slow",
  description: "慢工具",
  input: { kind: "json" as const, schema: { type: "object" } },
}

test("超时：超过 timeoutMs 的执行按错误返回，结果里带工具名", async () => {
  const registry = new ToolRegistry()
  registry.declare({
    definition,
    timeoutMs: 5,
    execute: () => new Promise(resolve => setTimeout(() => resolve("太晚了"), 50)),
  })
  const result = await registry.call({ id: toolCallId("c1"), name: "slow", input: {} })
  assert.match(result.error!, /工具超时：slow（5ms）/)
  assert.equal(result.value, undefined)
})

test("超时之前完成：结果照常返回", async () => {
  const registry = new ToolRegistry()
  registry.declare({
    definition,
    timeoutMs: 50,
    execute: () => "赶上了",
  })
  const result = await registry.call({ id: toolCallId("c2"), name: "slow", input: {} })
  assert.equal(result.value, "赶上了")
})

test("结果截断：超长文本按 maxResultChars 截断并注明原长", async () => {
  const registry = new ToolRegistry({ maxResultChars: 10 })
  registry.declare({
    definition,
    execute: () => "x".repeat(20),
  })
  const result = await registry.call({ id: toolCallId("c3"), name: "slow", input: {} })
  const value = result.value as string
  assert.ok(value.startsWith("x".repeat(10)))
  assert.match(value, /结果已截断，原长 20 字符/)
})

test("短结果与非字符串不截断", async () => {
  const registry = new ToolRegistry({ maxResultChars: 10 })
  registry.declare({ definition: { ...definition, name: "short" }, execute: () => ({ ok: true }) })
  const result = await registry.call({ id: toolCallId("c4"), name: "short", input: {} })
  assert.deepEqual(result.value, { ok: true })
})
