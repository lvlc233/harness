import assert from "node:assert/strict"
import test from "node:test"
import { ToolRegistry, validateToolInput } from "../src/tools/index.ts"
import { assertSupportedJsonSchema, validateJsonSchemaValue } from "../src/tools/json-schema.ts"
import { toolCallId } from "../src/ids/index.ts"
import type { ToolDefinition } from "../src/tools/contract.ts"

function definition(schema: Record<string, unknown>, name = "echo"): ToolDefinition {
  return { name, description: "回显", input: { kind: "json", schema } }
}

test("声明检查：子集之外的写法在声明时就拒绝", () => {
  assert.throws(() => assertSupportedJsonSchema({ type: "object", properties: {}, minimum: 1 }), /不在支持的子集/)
  assert.throws(() => assertSupportedJsonSchema({ type: "object", oneOf: [] }), /oneOf/)
  assert.throws(() => assertSupportedJsonSchema({ type: "object", required: "x" }), /required 必须是字符串数组/)
})

test("参数校验：必填、类型、额外字段都按声明报错", () => {
  const schema = {
    type: "object",
    properties: { path: { type: "string" }, limit: { type: "integer" } },
    required: ["path"],
    additionalProperties: false,
  }
  assert.deepEqual(validateJsonSchemaValue(schema, { path: "a", limit: 2 }), [])
  assert.match(validateJsonSchemaValue(schema, {})[0]!, /path 是必填参数/)
  assert.match(validateJsonSchemaValue(schema, { path: 1 })[0]!, /必须是 string/)
  assert.match(validateJsonSchemaValue(schema, { path: "a", extra: true })[0]!, /未声明的参数/)
})

test("oneOf：恰好一支成立才通过", () => {
  const schema = {
    oneOf: [
      { type: "object", properties: { a: { type: "string" } }, required: ["a"] },
      { type: "object", properties: { b: { type: "string" } }, required: ["b"] },
    ],
  }
  assert.deepEqual(validateJsonSchemaValue(schema, { a: "x" }), [])
  assert.match(validateJsonSchemaValue(schema, { a: "x", b: "y" })[0]!, /恰好匹配 oneOf 的一支/)
})

test("注册表：声明时校验 schema，调用时把参数错误变成结果", async () => {
  const registry = new ToolRegistry()
  registry.declare({
    definition: definition({ type: "object", properties: { path: { type: "string" } }, required: ["path"] }),
    execute: input => `读 ${(input as { path: string }).path}`,
  })
  assert.throws(
    () => registry.declare({ definition: definition({ type: "object", format: "x" }, "bad"), execute: () => 1 }),
    /不在支持的子集/,
  )

  const ok = await registry.call({ id: toolCallId("c1"), name: "echo", input: { path: "a.txt" } })
  assert.equal(ok.value, "读 a.txt")

  const missing = await registry.call({ id: toolCallId("c2"), name: "echo", input: {} })
  assert.match(missing.error!, /path 是必填参数/)

  const wrong = await registry.call({ id: toolCallId("c3"), name: "echo", input: { path: 1 } })
  assert.match(wrong.error!, /必须是 string/)
})

test("文本工具只收一段文本", () => {
  assert.equal(validateToolInput({ kind: "text" }, "hello"), undefined)
  assert.match(validateToolInput({ kind: "text" }, { a: 1 })!, /只接受一段文本/)
})
