import assert from "node:assert/strict"
import test from "node:test"
import { asChatModel, toModelRequest } from "../src/llm/chat-model.ts"
import { createOpenAIChatModel } from "../src/llm/providers/targets.ts"
import { messageId, toolCallId } from "../src/ids/index.ts"
import type { Model, ModelReply, ModelRequest } from "../src/llm/providers/contract.ts"
import type { ToolCall } from "../src/tools/contract.ts"
import type { Message } from "../src/message/index.ts"

const call: ToolCall = { id: toolCallId("c1"), name: "read", input: { path: "a.txt" } }

function history(): Message[] {
  return [
    { id: messageId("m1"), role: "user", parts: [{ type: "text", text: "读一下" }] },
    {
      id: messageId("m2"),
      role: "assistant",
      parts: [
        { type: "text", text: "好" },
        { type: "tool-call", call },
      ],
    },
    {
      id: messageId("m3"),
      role: "tool",
      parts: [{ type: "tool-result", call, value: "内容" }],
    },
  ]
}

test("翻译：消息变成请求条目，system 并进 instructions", () => {
  const request = toModelRequest({
    system: "你是助手",
    messages: [
      { id: messageId("s1"), role: "system", parts: [{ type: "text", text: "补充指令" }] },
      ...history(),
    ],
    tools: [
      { name: "read", description: "读文件", input: { kind: "json", schema: { type: "object" } } },
    ],
  })
  assert.equal(request.instructions, "你是助手\n\n补充指令")
  assert.deepEqual(request.items.map(item => item.kind), ["text", "text", "tool-call", "tool-result"])
  assert.equal(request.items[0]!.kind === "text" && request.items[0]!.from, "outside")
  assert.equal(request.tools?.length, 1)
})

test("翻译：final 与 tool-calls 各自映射到 ChatReply", async () => {
  const replies: ModelReply[] = [
    { kind: "final", text: "读完了" },
    { kind: "tool-calls", calls: [call], continuation: [] },
  ]
  const model: Model = {
    id: "test",
    async ask(_request: ModelRequest) {
      return replies.shift()!
    },
  }
  const chat = asChatModel(model)
  assert.deepEqual(await chat.ask({ system: "", messages: history(), tools: [] }), {
    kind: "text",
    text: "读完了",
  })
  const next = await chat.ask({ system: "", messages: history(), tools: [] })
  assert.equal(next.kind, "tool-calls")
  if (next.kind === "tool-calls") assert.equal(next.calls[0]!.name, "read")
})

test("流式与用量：observer 透传，用量映射到 ChatReply", async () => {
  const model: Model = {
    id: "test",
    async ask(_request, _signal, observer) {
      observer?.onText?.("答")
      return {
        kind: "final",
        text: "答案",
        usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 },
      }
    },
  }
  const seen: string[] = []
  const reply = await asChatModel(model).ask(
    { system: "", messages: history(), tools: [] },
    new AbortController().signal,
    { onText: delta => seen.push(delta) },
  )
  assert.deepEqual(seen, ["答"])
  assert.equal(reply.usage?.totalTokens, 5)
})

test("线协议：Chat Completions 真正发出请求体并解回文本（本地假 fetch）", async () => {
  const original = globalThis.fetch
  let body: Record<string, unknown> | undefined
  globalThis.fetch = async (_input, init) => {
    body = JSON.parse(String(init?.body))
    return new Response(
      JSON.stringify({
        choices: [{ message: { role: "assistant", content: "答案" }, finish_reason: "stop" }],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )
  }
  try {
    const chat = asChatModel(createOpenAIChatModel({ apiKey: "k", model: "test-model" }))
    const reply = await chat.ask({ system: "指令", messages: history().slice(0, 1), tools: [] })
    assert.deepEqual(reply, { kind: "text", text: "答案" })
    const messages = body?.["messages"] as { role: string; content: unknown }[]
    assert.equal(messages[0]!.role, "system")
    assert.equal(messages[1]!.role, "user")
  } finally {
    globalThis.fetch = original
  }
})
