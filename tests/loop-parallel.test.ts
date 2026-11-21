import assert from "node:assert/strict"
import test from "node:test"
import { Context } from "cordis"
import { toolsPlugin } from "../src/tools/index.ts"
import { llmPlugin } from "../src/llm/index.ts"
import { contextPlugin } from "../src/context/index.ts"
import { agentPlugin } from "../src/agent/index.ts"
import { agentLoopPlugin } from "../src/agent-loop/index.ts"
import { toolCallId } from "../src/ids/index.ts"
import type { ChatModel } from "../src/llm/index.ts"

const callA = { id: toolCallId("a"), name: "a", input: {} }
const callB = { id: toolCallId("b"), name: "b", input: {} }

async function runtime(model: ChatModel, parallelTools: boolean) {
  const ctx = new Context()
  await ctx.use(toolsPlugin())
  await ctx.use(llmPlugin())
  await ctx.use(contextPlugin())
  await ctx.use(agentPlugin())
  await ctx.use(agentLoopPlugin({ provider: "fake", model: "test", parallelTools }))
  ctx.llm!.register("fake", () => model)
  return ctx
}

function model(): ChatModel {
  let step = 0
  return {
    async ask() {
      step += 1
      return step === 1
        ? { kind: "tool-calls", calls: [callA, callB] }
        : { kind: "text", text: "完成" }
    },
  }
}

test("并发工具：两步重叠执行，结果仍按调用顺序落账", async () => {
  const events: string[] = []
  const ctx = await runtime(model(), true)
  ctx.tools!.declare({
    definition: { name: "a", description: "A", input: { kind: "json", schema: { type: "object" } } },
    async execute() {
      events.push("a:start")
      await new Promise(resolve => setTimeout(resolve, 30))
      events.push("a:end")
      return "A"
    },
  })
  ctx.tools!.declare({
    definition: { name: "b", description: "B", input: { kind: "json", schema: { type: "object" } } },
    async execute() {
      events.push("b:start")
      return "B"
    },
  })
  const handle = await ctx.agents!.create()
  handle.agent.followup({ parts: [{ type: "text", text: "跑" }] })
  await handle.agent.whenIdle()

  assert.deepEqual(events, ["a:start", "b:start", "a:end"])
  const results = handle.agent.session
    .deriveMessages()
    .filter(item => item.role === "tool")
    .map(item => {
      const part = item.parts[0]!
      return part.type === "tool-result" ? part.value : undefined
    })
  assert.deepEqual(results, ["A", "B"])
})

test("串行工具：默认一个跑完再跑下一个", async () => {
  const events: string[] = []
  const ctx = await runtime(model(), false)
  for (const name of ["a", "b"]) {
    ctx.tools!.declare({
      definition: { name, description: name, input: { kind: "json", schema: { type: "object" } } },
      async execute() {
        events.push(name + ":start")
        await new Promise(resolve => setTimeout(resolve, 10))
        events.push(name + ":end")
        return name
      },
    })
  }
  const handle = await ctx.agents!.create()
  handle.agent.followup({ parts: [{ type: "text", text: "跑" }] })
  await handle.agent.whenIdle()
  assert.deepEqual(events, ["a:start", "a:end", "b:start", "b:end"])
})

test("取消：中断后只留一条 interrupt，状态回到 idle", async () => {
  const ctx = await runtime(
    {
      ask(_request, signal) {
        return new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new Error("aborted")))
        })
      },
    },
    false,
  )
  const handle = await ctx.agents!.create()
  handle.agent.followup({ parts: [{ type: "text", text: "开始" }] })
  await new Promise(resolve => setTimeout(resolve, 10))
  handle.agent.cancel("用户打断")
  await handle.agent.whenIdle()

  const interrupts = handle.agent.session.read().filter(event => event.type === "interrupt")
  assert.equal(interrupts.length, 1)
  assert.equal(handle.agent.status, "idle")
})
