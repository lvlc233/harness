import assert from "node:assert/strict"
import test from "node:test"
import { Session } from "../src/record-session/index.ts"
import { toolCallId } from "../src/ids/index.ts"
import { messageText } from "../src/message/index.ts"

const call = { id: toolCallId("c1"), name: "read", input: { path: "a.txt" } }

test("修复：给没有结果的工具调用补一条错误结果，历史闭合", () => {
  const session = new Session()
  session.append("user/message", { parts: [{ type: "text", text: "读文件" }] })
  session.append("assistant/message", { parts: [{ type: "tool-call", call }] })
  assert.equal(session.repairInterrupted(), 1)

  const messages = session.deriveMessages()
  assert.deepEqual(messages.map(item => item.role), ["user", "assistant", "tool"])
  const last = messages.at(-1)!
  assert.equal(last.parts[0]!.type, "tool-result")
  if (last.parts[0]!.type === "tool-result") {
    assert.match(last.parts[0]!.error!, /被中断/)
  }
})

test("修复：已有结果的调用不重复补，重复调用是空操作", () => {
  const session = new Session()
  session.append("user/message", { parts: [{ type: "text", text: "读" }] })
  session.append("assistant/message", { parts: [{ type: "tool-call", call }] })
  session.append("tool/result", { call, value: "内容" })
  assert.equal(session.repairInterrupted(), 0)
  assert.equal(session.repairInterrupted(), 0)
  assert.equal(session.deriveMessages().length, 3)
})

test("修复：多个未闭合调用各自补一条", () => {
  const session = new Session()
  const other = { id: toolCallId("c2"), name: "write", input: {} }
  session.append("assistant/message", {
    parts: [{ type: "tool-call", call }, { type: "tool-call", call: other }],
  })
  assert.equal(session.repairInterrupted("中断"), 2)
  const results = session.deriveMessages().filter(item => item.role === "tool")
  assert.equal(results.length, 2)
  assert.ok(results.every(item => messageText(item) === ""))
})
