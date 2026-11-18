import { createHash } from "node:crypto";
import type { RunMessage } from "../src/domain/harness";

/** Preserve inherited identities; deterministic IDs make legacy migration repeatable. */
export function identifyMessages(messages: RunMessage[], runId: string, createdAt: number, previous: RunMessage[] = []) {
  let changed = false;
  for (const [index, message] of messages.entries()) {
    const candidate = previous[index];
    const inherited = candidate && candidate.role === message.role && candidate.content === message.content &&
      JSON.stringify(candidate.parts) === JSON.stringify(message.parts) &&
      JSON.stringify(candidate.tool_calls) === JSON.stringify(message.tool_calls) && candidate.tool_call_id === message.tool_call_id;
    if (!message.messageId) {
      message.messageId = inherited && candidate.messageId || createHash("sha256").update(`${runId}:${index}`).digest("hex");
      changed = true;
    }
    if (message.createdAt === undefined) { message.createdAt = inherited && candidate.createdAt !== undefined ? candidate.createdAt : createdAt; changed = true; }
    if (!message.sourceRunId) { message.sourceRunId = inherited && candidate.sourceRunId || runId; changed = true; }
  }
  return changed;
}

/** Project structured content for existing text/function-call model transports. */
export function projectMessage(message: RunMessage): RunMessage {
  if (!message.parts) return message;
  const content: string[] = [];
  const calls: NonNullable<RunMessage["tool_calls"]> = [];
  let resultId: string | undefined;
  for (const part of message.parts) {
    if (part.type === "text") content.push(part.text);
    else if (part.type === "attachment") content.push(`Attachment ${JSON.stringify(part.name)} (${part.mediaType}), retained output ${part.outputId}. Use read_output to inspect this reference.`);
    else if (part.type === "tool-call") calls.push({ id: part.callId, type: "function", function: { name: part.name, arguments: part.arguments } });
    else { content.push(part.text); resultId = part.callId; }
  }
  return { ...message, content: content.join("\n") || null,
    tool_calls: calls.length ? calls : undefined, tool_call_id: resultId };
}
