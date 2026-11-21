import assert from "node:assert/strict"
import test from "node:test"
import { Context } from "cordis"
import { toolsPlugin } from "../src/tools/index.ts"
import { llmPlugin } from "../src/llm/index.ts"
import { contextPlugin } from "../src/context/index.ts"
import { agentPlugin } from "../src/agent/index.ts"
import { agentLoopPlugin } from "../src/agent-loop/index.ts"
import { messageText } from "../src/message/index.ts"
import type { ChatModel, ChatReply } from "../src/llm/index.ts"
import type { LoopOptions } from "../src/agent-loop/index.ts"

async function runtime(model: ChatModel, options: Partial<LoopOptions> = {}) {
  const ctx = new Context()
  await ctx.use(toolsPlugin())
  await ctx.use(llmPlugin())
  await ctx.use(contextPlugin())
  await ctx.use(agentPlugin())
  await ctx.use(agentLoopPlugin({ provider: "fake", model: "test", ...options }))
  ctx.llm!.register("fake", () => model)
  return ctx
}

function scripted(replies: ChatReply[]): ChatModel {
  return {
    async ask() {
      const next = replies.shift()
      if (!next) throw new Error("脚本里的回复用完了")
      return next
    },
  }
}

test("请求头落账：一轮一条；内容变了才再记一条", async () => {
  const ctx = await runtime(scripted([
    { kind: "text", text: "一" },
    { kind: "text", text: "二" },
  ]))
  const handle = await ctx.agents!.create()
  handle.agent.followup({ parts: [{ type: "text", text: "问" }] })
  await handle.agent.whenIdle()

  let headers = handle.agent.session.read().filter(event => event.type === "request/header")
  assert.equal(headers.length, 1)
  assert.deepEqual(headers[0]!.data, { system: "", tools: [] })

  // 换一段系统指令，下一轮请求头应当变化
  ctx.prompt!.add({ name: "intro", order: 0, text: "你是助手" })
  handle.agent.followup({ parts: [{ type: "text", text: "再问" }] })
  await handle.agent.whenIdle()
  headers = handle.agent.session.read().filter(event => event.type === "request/header")
  assert.equal(headers.length, 2)
  assert.deepEqual(headers[1]!.data, { system: "你是助手", tools: [] })
})

test("压缩触发：到阈值就藏旧段并写摘要，摘要排在历史最前", async () => {
  const seen: string[][] = []
  const ctx = await runtime(
    scripted([
      { kind: "text", text: "答一" },
      { kind: "text", text: "答二" },
      { kind: "text", text: "答三" },
    ]),
    {
      compaction: {
        maxMessages: 2,
        keepMessages: 2,
        summarize: async messages => {
          seen.push(messages.map(item => messageText(item)))
          return `摘要：${messages.length} 条`
        },
      },
    },
  )
  const handle = await ctx.agents!.create()
  for (const question of ["问一", "问二", "问三"]) {
    handle.agent.followup({ parts: [{ type: "text", text: question }] })
    await handle.agent.whenIdle()
  }

  const compactions = handle.agent.session.read().filter(event => event.type === "compaction")
  assert.equal(compactions.length, 1)
  assert.deepEqual(seen[0], ["问一", "答一"])

  const messages = handle.agent.session.deriveMessages()
  assert.deepEqual(messages.map(item => item.role), ["system", "user", "assistant", "user", "assistant"])
  assert.match(messageText(messages[0]!), /摘要：2 条/)
  assert.ok(!messages.some(item => messageText(item) === "问一"))
  assert.equal(messageText(messages[1]!), "问二")
})

test("压缩后消息数回落，不会每轮都压", async () => {
  const ctx = await runtime(
    scripted([
      { kind: "text", text: "答一" },
      { kind: "text", text: "答二" },
      { kind: "text", text: "答三" },
    ]),
    {
      compaction: {
        maxMessages: 2,
        keepMessages: 2,
        summarize: async messages => `摘要：${messages.length}`,
      },
    },
  )
  const handle = await ctx.agents!.create()
  for (const question of ["一", "二", "三"]) {
    handle.agent.followup({ parts: [{ type: "text", text: question }] })
    await handle.agent.whenIdle()
  }
  const compactions = handle.agent.session.read().filter(event => event.type === "compaction")
  assert.equal(compactions.length, 1)
})
