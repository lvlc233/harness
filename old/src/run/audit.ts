import type { RunMessage } from "../contract/harness";

export function auditTranscript(messages: RunMessage[]) {
  const pending = new Map<string, { callId: string; toolName: string; messageIndex: number }>();
  const unknownOutcomes: { callId: string; toolName: string; messageIndex: number }[] = [];
  const issues: { messageIndex: number; code: string }[] = [];
  let calls = 0, results = 0;
  for (const [messageIndex, message] of messages.entries()) {
    if (message.role !== "tool" && pending.size) { unknownOutcomes.push(...pending.values()); pending.clear(); }
    if (message.role === "assistant") {
      for (const call of message.tool_calls ?? []) {
        calls++;
        if (pending.has(call.id)) issues.push({ messageIndex, code: "duplicate_call_id" });
        pending.set(call.id, { callId: call.id, toolName: call.function.name, messageIndex });
      }
    } else if (message.role === "tool") {
      results++;
      if (!message.tool_call_id || !pending.delete(message.tool_call_id)) issues.push({ messageIndex, code: "orphan_tool_result" });
    }
  }
  unknownOutcomes.push(...pending.values());
  return { schemaVersion: 1, consistent: issues.length === 0, calls, results, issues, unknownOutcomes };
}
