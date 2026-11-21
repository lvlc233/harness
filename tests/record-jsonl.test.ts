import assert from "node:assert/strict"
import { mkdtempSync, rmSync, readdirSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { Context } from "cordis"
import { toolsPlugin } from "../src/tools/index.ts"
import { llmPlugin } from "../src/llm/index.ts"
import { contextPlugin } from "../src/context/index.ts"
import { agentPlugin } from "../src/agent/index.ts"
import { agentLoopPlugin } from "../src/agent-loop/index.ts"
import { JsonlRecordPersistence } from "../src/record-session-jsonl/index.ts"
import { Session } from "../src/record-session/index.ts"
import { Record } from "../src/record/index.ts"
import { recordId, sessionId } from "../src/ids/index.ts"
import { messageText } from "../src/message/index.ts"
import type { ChatModel } from "../src/llm/index.ts"

async function runtime(model: ChatModel) {
  const ctx = new Context()
  await ctx.use(toolsPlugin())
  await ctx.use(llmPlugin())
  await ctx.use(contextPlugin())
  await ctx.use(agentPlugin())
  await ctx.use(agentLoopPlugin({ provider: "fake", model: "test" }))
  ctx.llm!.register("fake", () => model)
  return ctx
}

test("一轮对话落成 jsonl，重启后按记录回放", async () => {
  const dir = mkdtempSync(join(tmpdir(), "harness-jsonl-"))
  try {
    const replies = [
      { kind: "text" as const, text: "第一句" },
      { kind: "text" as const, text: "第二句" },
    ]
    const model: ChatModel = {
      async ask() {
        const next = replies.shift()
        if (!next) throw new Error("脚本用完了")
        return next
      },
    }
    const ctx = await runtime(model)
    const persistence = new JsonlRecordPersistence(dir)
    const handle = await ctx.agents!.create({ persistence, sessionId: sessionId("s1") })
    handle.agent.followup({ parts: [{ type: "text", text: "你好" }] })
    await handle.agent.whenIdle()
    handle.agent.followup({ parts: [{ type: "text", text: "再来" }] })
    await handle.agent.whenIdle()
    await handle.agent.session.flush()

    const files = readdirSync(dir)
    assert.deepEqual(files, ["s1.jsonl"])
    const lines = readFileSync(join(dir, "s1.jsonl"), "utf8").trimEnd().split("\n")
    assert.equal(lines.length, handle.agent.session.seq)

    // 模拟重启：新建持久化实例与记录，按同一个 id 读回
    const reopened = new Session({
      record: new Record(recordId("s1"), new JsonlRecordPersistence(dir)),
    })
    assert.equal(reopened.seq, handle.agent.session.seq)
    assert.deepEqual(
      reopened.deriveMessages().map(item => messageText(item)),
      ["你好", "第一句", "再来", "第二句"],
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
