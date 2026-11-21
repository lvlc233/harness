import assert from "node:assert/strict"
import test from "node:test"
import { asChatModel } from "../src/llm/chat-model.ts"
import { createOpenAIChatModel } from "../src/llm/providers/targets.ts"

test("重试：429 且 retry-after 为 0 时重试一次后成功", async () => {
  const original = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => {
    calls += 1
    if (calls === 1) {
      return new Response(JSON.stringify({ error: { code: "rate_limit" } }), {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": "0" },
      })
    }
    return new Response(
      JSON.stringify({ choices: [{ message: { role: "assistant", content: "好了" }, finish_reason: "stop" }] }),
      { status: 200, headers: { "content-type": "application/json" } },
    )
  }
  try {
    const chat = asChatModel(
      createOpenAIChatModel({ apiKey: "k", model: "m", maxRetries: 1 }),
    )
    const reply = await chat.ask({
      system: "",
      messages: [{ id: "m1" as never, role: "user", parts: [{ type: "text", text: "hi" }] }],
      tools: [],
    })
    assert.deepEqual(reply, { kind: "text", text: "好了" })
    assert.equal(calls, 2)
  } finally {
    globalThis.fetch = original
  }
})
