/**
 * 会话的第二个视图：给人看的时间线（一轮一句，工具调用折叠）。
 *
 * 它只用 session 公开的 read() 读事件，不碰消息投影，不 import agent/llm。
 * 和"模型历史"对照：模型看见 tool 消息，人看见一轮里的工具调用摘要。
 */
import type { RecordEvent } from "../../src/record/index.ts"

export interface TranscriptTool {
  readonly name: string
  readonly input: unknown
  readonly result?: unknown
  readonly error?: string
}

export interface TranscriptTurn {
  readonly input: string
  readonly output: string
  readonly tools: readonly TranscriptTool[]
  readonly interrupted: boolean
}

export function transcriptOf(events: readonly RecordEvent[]): readonly TranscriptTurn[] {
  const turns: TranscriptTurn[] = []
  let current: { input: string; output: string; tools: TranscriptTool[]; interrupted: boolean } | undefined

  const flush = () => {
    if (current) turns.push(current)
    current = undefined
  }

  for (const event of events) {
    const data = event.data as { [key: string]: unknown }
    if (event.type === "user/message") {
      flush()
      current = { input: textOf(data["parts"]), output: "", tools: [], interrupted: false }
    } else if (!current) {
      continue
    } else if (event.type === "assistant/message") {
      const parts = Array.isArray(data["parts"]) ? data["parts"] : []
      for (const part of parts) {
        if ((part as { type?: string }).type === "text") {
          current.output += String((part as { text?: unknown }).text ?? "")
        } else if ((part as { type?: string }).type === "tool-call") {
          const call = (part as { call?: { name?: unknown; input?: unknown } }).call
          current.tools.push({ name: String(call?.name ?? "?"), input: call?.input })
        }
      }
    } else if (event.type === "tool/result") {
      const call = data["call"] as { id?: unknown; name?: string } | undefined
      const target = current.tools.find(tool => tool.name === (call?.name ?? ""))
      const slot = target ?? current.tools[current.tools.length - 1]
      if (slot) {
        const result: TranscriptTool = {
          ...slot,
          ...(data["value"] === undefined ? {} : { result: data["value"] }),
          ...(data["error"] === undefined ? {} : { error: String(data["error"]) }),
        }
        current.tools[current.tools.indexOf(slot)] = result
      }
    } else if (event.type === "interrupt") {
      current.interrupted = true
    }
  }
  flush()
  return turns
}

function textOf(parts: unknown): string {
  if (!Array.isArray(parts)) return ""
  return parts
    .filter(part => (part as { type?: string }).type === "text")
    .map(part => String((part as { text?: unknown }).text ?? ""))
    .join("")
}
