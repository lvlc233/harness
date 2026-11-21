/**
 * 只读记录层的消费者：审计/计费视图。
 *
 * 这个文件故意只 import record 的事件类型，不 import session、message、
 * agent。它证明"记录层"能独立提供价值：不解释会话，也能回答
 * "发生了什么、花了多少、哪些调用没闭合"。
 */
import type { RecordEvent } from "../../src/record/index.ts"

export interface RecordAudit {
  readonly events: number
  readonly types: Readonly<Record<string, number>>
  readonly usage: { readonly input: number; readonly output: number }
  readonly unresolvedCalls: readonly string[]
  readonly errors: number
  readonly interrupts: number
}

export function auditRecord(events: readonly RecordEvent[]): RecordAudit {
  const types: { [type: string]: number } = {}
  let input = 0
  let output = 0
  let errors = 0
  let interrupts = 0
  const calls = new Map<string, string>()
  const resolved = new Set<string>()

  for (const event of events) {
    types[event.type] = (types[event.type] ?? 0) + 1
    const data = event.data as { [key: string]: unknown }
    switch (event.type) {
      case "usage":
        input += typeof data["input"] === "number" ? data["input"] : 0
        output += typeof data["output"] === "number" ? data["output"] : 0
        break
      case "error":
        errors += 1
        break
      case "interrupt":
        interrupts += 1
        break
      case "assistant/message": {
        const parts = data["parts"]
        if (Array.isArray(parts)) {
          for (const part of parts) {
            const callId = (part as { call?: { id?: unknown } }).call?.id
            if (typeof callId === "string") calls.set(callId, callId)
          }
        }
        break
      }
      case "tool/result": {
        const callId = (data["call"] as { id?: unknown })?.id
        if (typeof callId === "string") resolved.add(callId)
        break
      }
      default:
        break
    }
  }

  return {
    events: events.length,
    types,
    usage: { input, output },
    unresolvedCalls: [...calls.keys()].filter(id => !resolved.has(id)),
    errors,
    interrupts,
  }
}
