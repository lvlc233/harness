import assert from "node:assert/strict"
import test from "node:test"
import { Context } from "cordis"
import { toolsPlugin } from "../src/tools/index.ts"
import { llmPlugin } from "../src/llm/index.ts"
import { contextPlugin } from "../src/context/index.ts"
import { agentPlugin } from "../src/agent/index.ts"
import { agentLoopPlugin } from "../src/agent-loop/index.ts"
import { messageText } from "../src/message/index.ts"
import { toolCallId } from "../src/ids/index.ts"
import type { ChatModel, ChatReply } from "../src/llm/index.ts"
import type { Agent } from "../src/agent/index.ts"

const readCall = { id: toolCallId("c1"), name: "read", input: { path: "a.txt" } }

function scripted(replies: ChatReply[]): ChatModel {
  return {
    async ask() {
      const next = replies.shift()
      if (!next) throw new Error("脚本里的回复用完了")
      return next
    },
  }
}

async function runtime(model: ChatModel) {
  const ctx = new Context()
  await ctx.use(toolsPlugin())
  await ctx.use(llmPlugin())
  await ctx.use(contextPlugin())
  await ctx.use(agentPlugin())
  await ctx.use(agentLoopPlugin({ provider: "fake", model: "test" }))
  ctx.llm!.register("fake", () => model)
  ctx.tools!.declare({
    definition: {
      name: "read",
      description: "读文件",
      input: { kind: "json", schema: { type: "object", required: ["path"] } },
    },
    execute(input) {
      return `内容：${(input as { path: string }).path}`
    },
  })
  return ctx
}

test("一轮对话：先工具后回答，事件与消息都落账", async () => {
  const ctx = await runtime(scripted([
    { kind: "tool-calls", calls: [readCall], usage: { inputTokens: 3, outputTokens: 1, totalTokens: 4 } },
    { kind: "text", text: "读完了", usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 } },
  ]))
  const handle = await ctx.agents!.create()
  handle.agent.followup({ parts: [{ type: "text", text: "读 a.txt" }] })
  await handle.agent.whenIdle()

  const messages = handle.agent.session.deriveMessages()
  assert.deepEqual(messages.map(item => item.role), ["user", "assistant", "tool", "assistant"])
  assert.equal(messageText(messages.at(-1)!), "读完了")
  const toolMessage = messages[2]!
  assert.equal(toolMessage.parts[0]!.type, "tool-result")

  const types = handle.agent.session.read().map(event => event.type)
  assert.ok(types.includes("step/start"))
  assert.ok(types.includes("tool/result"))
  assert.ok(types.includes("usage"))
  const usage = handle.agent.session.read().filter(event => event.type === "usage")
  assert.deepEqual(usage.map(event => event.data), [
    { input: 3, output: 1 },
    { input: 5, output: 2 },
  ])
  assert.equal(handle.agent.status, "idle")
})

test("注入不唤醒：没有 followup 时 agent 保持空闲", async () => {
  const replies: ChatReply[] = []
  const model = { ask: async () => replies.shift() ?? { kind: "text" as const, text: "好" } }
  const ctx = await runtime(model)
  const handle = await ctx.agents!.create()
  handle.agent.inject({ parts: [{ type: "text", text: "背景信息" }], source: "inject" })
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(handle.agent.status, "idle")
  assert.equal(handle.agent.session.seq, 0)

  // 下一次 followup 会把它带进同一轮
  handle.agent.followup({ parts: [{ type: "text", text: "继续" }] })
  await handle.agent.whenIdle()
  const roles = handle.agent.session.deriveMessages().map(item => item.role)
  assert.deepEqual(roles, ["user", "user", "assistant"])
})

test("steering：跑批中插入的输入下一步进历史，不打断当前步", async () => {
  let agent: Agent | undefined
  let calls = 0
  const model: ChatModel = {
    async ask() {
      calls += 1
      if (calls === 1) {
        agent!.steer({ parts: [{ type: "text", text: "插入" }] })
        return { kind: "tool-calls", calls: [readCall] }
      }
      return { kind: "text", text: "完成" }
    },
  }
  const ctx = await runtime(model)
  const handle = await ctx.agents!.create()
  agent = handle.agent
  handle.agent.followup({ parts: [{ type: "text", text: "开始" }] })
  await handle.agent.whenIdle()

  const messages = handle.agent.session.deriveMessages()
  assert.deepEqual(messages.map(item => item.role), ["user", "assistant", "tool", "user", "assistant"])
  assert.equal(messageText(messages[3]!), "插入")
  assert.equal(messageText(messages[4]!), "完成")
})

test("回放：同一条记录重新开会话，消息不变", async () => {
  const ctx = await runtime(scripted([{ kind: "text", text: "答案" }]))
  const handle = await ctx.agents!.create()
  handle.agent.followup({ parts: [{ type: "text", text: "问题" }] })
  await handle.agent.whenIdle()
  const before = handle.agent.session.deriveMessages()

  const replay = new (await import("../src/record-session/index.ts")).Session({
    id: handle.agent.session.id,
    record: handle.agent.session.record,
  })
  assert.deepEqual(
    replay.deriveMessages().map(item => messageText(item)),
    before.map(item => messageText(item)),
  )
})
