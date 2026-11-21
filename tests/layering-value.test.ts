import assert from "node:assert/strict"
import test from "node:test"
import { Session } from "../src/record-session/index.ts"
import { Record } from "../src/record/index.ts"
import { recordId, toolCallId } from "../src/ids/index.ts"
import { auditRecord } from "./support/audit-record.ts"
import { transcriptOf } from "./support/transcript-view.ts"

const call = { id: toolCallId("c1"), name: "read", input: { path: "a.txt" } }

function conversation(): Session {
  const session = new Session()
  session.append("user/message", { parts: [{ type: "text", text: "读文件" }] })
  session.append("assistant/message", {
    parts: [
      { type: "text", text: "好" },
      { type: "tool-call", call },
    ],
  })
  session.append("tool/result", { call, value: "内容" })
  session.append("usage", { input: 10, output: 2 })
  return session
}

test("记录层独立可用：只拿事件就能审计，不需要会话、消息、agent", () => {
  // 这条记录完全不经过 Session：只写 record、只读 record
  const record = new Record<{ [type: string]: unknown }>(recordId("audit-only"))
  record.append("assistant/message", { parts: [{ type: "tool-call", call }] })
  record.append("usage", { input: 3, output: 1 })
  const audit = auditRecord(record.snapshot())
  assert.equal(audit.events, 2)
  assert.equal(audit.types["assistant/message"], 1)
  assert.deepEqual(audit.usage, { input: 3, output: 1 })
  assert.deepEqual(audit.unresolvedCalls, ["c1"])
})

test("同一份记录，两个读者各取所需：审计看计数，时间线看轮次", () => {
  const session = conversation()
  const events = session.record.snapshot()

  const audit = auditRecord(events)
  assert.equal(audit.events, 4)
  assert.deepEqual(audit.usage, { input: 10, output: 2 })
  assert.deepEqual(audit.unresolvedCalls, [])

  const turns = transcriptOf(events)
  assert.equal(turns.length, 1)
  assert.equal(turns[0]!.input, "读文件")
  assert.equal(turns[0]!.output, "好")
  assert.equal(turns[0]!.tools[0]!.name, "read")
  assert.equal(turns[0]!.tools[0]!.result, "内容")
  assert.equal(turns[0]!.interrupted, false)

  // 模型历史是第三种读法：tool 结果单独成一条消息
  assert.deepEqual(session.deriveMessages().map(item => item.role), ["user", "assistant", "tool"])
})

test("时间线视图不因未闭合调用而崩，能标出中断", () => {
  const session = conversation()
  session.append("assistant/message", { parts: [{ type: "tool-call", call: { ...call, id: toolCallId("c2") } }] })
  session.append("interrupt", { reason: "用户打断" })
  const turns = transcriptOf(session.record.snapshot())
  assert.equal(turns.length, 1)
  assert.equal(turns[0]!.interrupted, true)
  assert.equal(turns[0]!.tools.length, 2)
})
