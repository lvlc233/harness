import assert from "node:assert/strict"
import test from "node:test"
import { Session } from "../src/record-session/index.ts"
import { messageText } from "../src/message/index.ts"
import { messageId, toolCallId } from "../src/ids/index.ts"

const readCall = { id: toolCallId("c1"), name: "read", input: { path: "a.txt" } }

function conversation(): Session {
  const session = new Session()
  session.append("system/message", { text: "你是助手" })
  session.append("user/message", { parts: [{ type: "text", text: "读一下 a.txt" }] })
  session.append("assistant/message", {
    parts: [
      { type: "text", text: "好" },
      { type: "tool-call", call: readCall },
    ],
  })
  session.append("tool/call", { call: readCall })
  session.append("tool/result", { call: readCall, value: "内容" })
  return session
}

test("会话：事件投影成模型历史（角色与顺序）", () => {
  const messages = conversation().deriveMessages()
  assert.deepEqual(messages.map(item => item.role), ["system", "user", "assistant", "tool"])
  assert.equal(messageText(messages[1]!), "读一下 a.txt")
  const last = messages[3]!
  assert.equal(last.parts[0]!.type, "tool-result")
})

test("会话：日志事件（step/usage/error）不进历史，但留在记录里", () => {
  const session = conversation()
  const before = session.seq
  session.append("step/start", { step: 0 })
  session.append("usage", { input: 10, output: 5 })
  session.append("step/end", { step: 0, reason: "final" })
  session.append("error", { message: "出错了" })
  assert.equal(session.seq, before + 4)
  assert.equal(session.deriveMessages().length, 4)
})

test("会话：压缩事件把一段历史藏起来，原始事件还在", () => {
  const session = conversation()
  const before = session.seq
  session.append("compaction", { startSeq: 1, endSeq: 3 })
  const messages = session.deriveMessages()
  assert.deepEqual(messages.map(item => item.role), ["system", "tool"])
  assert.equal(session.seq, before + 1)
})

test("会话：自定义事件可以注册投影", () => {
  const session = conversation()
  session.append("custom/note", { text: "提醒" })
  const off = session.registerProjection("custom/note", event => ({
    id: messageId("m-" + event.seq),
    role: "system",
    parts: [{ type: "text", text: String((event.data as { text: string }).text) }],
  }))
  const messages = session.deriveMessages()
  assert.equal(messages.at(-1)!.role, "system")
  assert.equal(messageText(messages.at(-1)!), "提醒")
  off()
  assert.equal(session.deriveMessages().length, 4)
})

test("会话：fork 复制前缀并记下继承边界", () => {
  const parent = conversation()
  const child = parent.fork(3)
  assert.equal(child.record.at(3)!.type, "session/inherited")
  assert.equal((child.record.at(3)!.data as { inheritedEvents: number }).inheritedEvents, 3)
  assert.deepEqual(
    child.deriveMessages().map(item => item.role).slice(0, 3),
    ["system", "user", "assistant"],
  )
  // 子会话继续追加，父会话不受影响
  child.append("user/message", { parts: [{ type: "text", text: "继续" }] })
  assert.equal(parent.seq, 5)
  assert.equal(child.seq, 5)
})
