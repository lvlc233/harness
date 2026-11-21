import assert from "node:assert/strict"
import test from "node:test"
import { Context } from "cordis"
import { toolsPlugin, ToolRegistry } from "../src/tools/index.ts"
import { llmPlugin } from "../src/llm/index.ts"
import { contextPlugin } from "../src/context/index.ts"
import { agentPlugin } from "../src/agent/index.ts"
import { agentLoopPlugin } from "../src/agent-loop/index.ts"
import type { ChatModel, ChatRequest } from "../src/llm/index.ts"

test("展示改写：list 返回 present 之后的样子，执行仍按声明", async () => {
  const registry = new ToolRegistry()
  registry.declare({
    definition: { name: "read", description: "很长的描述", input: { kind: "json", schema: { type: "object" } } },
    present: definition => ({ ...definition, description: "短描述" }),
    execute: () => "ok",
  })
  const [definition] = registry.list()
  assert.equal(definition!.description, "短描述")
  const result = await registry.call({ id: "c1" as never, name: "read", input: {} })
  assert.equal(result.value, "ok")
})

test("能力上限：provider 声明比配置更小时取小的", async () => {
  const ctx = new Context()
  await ctx.use(toolsPlugin())
  await ctx.use(llmPlugin())
  await ctx.use(contextPlugin())
  await ctx.use(agentPlugin())
  await ctx.use(agentLoopPlugin({ provider: "fake", model: "test", maxOutputTokens: 4096 }))
  let seen: ChatRequest | undefined
  const model: ChatModel = {
    async ask(request) {
      seen = request
      return { kind: "text", text: "好" }
    },
  }
  ctx.llm!.register("fake", () => model, { maxOutputTokens: 1024 })
  const handle = await ctx.agents!.create()
  handle.agent.followup({ parts: [{ type: "text", text: "问" }] })
  await handle.agent.whenIdle()
  assert.equal(seen?.maxOutputTokens, 1024)
})
