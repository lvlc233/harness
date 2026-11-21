import assert from "node:assert/strict"
import test from "node:test"
import { Session } from "../src/record-session/index.ts"
import { toolCallId } from "../src/ids/index.ts"

const call = { id: toolCallId("c1"), name: "read", input: { path: "a" } }

test("surface 校验：空消息拒绝", () => {
  const session = new Session()
  assert.throws(() => session.append("user/message", { parts: [] }), /至少要有一段内容/)
  assert.throws(() => session.append("assistant/message", { parts: [] }), /至少要有一段内容/)
})

test("surface 校验：assistant 消息里的 tool-call id 不能重复", () => {
  const session = new Session()
  assert.throws(
    () => session.append("assistant/message", { parts: [{ type: "tool-call", call }, { type: "tool-call", call }] }),
    /tool-call id 重复/,
  )
})

test("surface 校验：tool/result 必须带调用标识", () => {
  const session = new Session()
  assert.throws(
    () => session.append("tool/result", { call: {} as never, value: 1 }),
    /call\.id/,
  )
})

test("surface 校验：请求头与压缩区间", () => {
  const session = new Session()
  assert.throws(
    () => session.append("request/header", { system: 1 as never, tools: [] }),
    /system 必须是字符串/,
  )
  assert.throws(
    () => session.append("compaction", { startSeq: 3, endSeq: 1 }),
    /区间不合法/,
  )
})

test("surface 校验：合法事件照常追加", () => {
  const session = new Session()
  session.append("user/message", { parts: [{ type: "text", text: "hi" }] })
  session.append("assistant/message", { parts: [{ type: "tool-call", call }] })
  session.append("tool/result", { call, value: "ok" })
  session.append("request/header", { system: "", tools: [] })
  assert.equal(session.seq, 4)
})
