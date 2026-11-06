import type { KernelMessage, KernelTool, ToolCall } from "./runtime";
import { PublicRuntimeError } from "../runtime-contract";
import { readModelEvents } from "./model-sse";
import { isTokenCount } from "../../src/domain/run-usage";

export function responsesInput(messages: KernelMessage[], tools: KernelTool[]) {
  const input: object[] = [];
  for (const message of messages) {
    if (message.role === "tool") {
      if (!message.tool_call_id) throw new Error("Missing tool result ID");
      input.push({ type: "function_call_output", call_id: message.tool_call_id, output: message.content ?? "" });
      continue;
    }
    if (message.content) input.push({ role: message.role, content: message.content });
    for (const call of message.tool_calls ?? []) {
      input.push({ type: "function_call", call_id: call.id, name: call.function.name, arguments: call.function.arguments });
    }
  }
  return {
    input,
    ...(tools.length ? { tools: tools.map(({ name, description, parameters }) =>
      ({ type: "function", name, description, parameters, strict: false })) } : {}),
  };
}

/** Only a completed response can contribute executable tool calls. */
export function completedResponse(response: any): KernelMessage {
  const invalid = () => new PublicRuntimeError("Responses output incomplete or incompatible");
  if (response?.status !== "completed" || !Array.isArray(response.output)) throw invalid();
  const text: string[] = [];
  const calls: ToolCall[] = [];
  const ids = new Set<string>();
  for (const item of response.output) {
    if (item?.type === "message" && item.role === "assistant" && Array.isArray(item.content)) {
      if (item.status !== "completed") throw invalid();
      for (const block of item.content) {
        if (block?.type === "output_text" && typeof block.text === "string") text.push(block.text);
        else if (block?.type === "refusal" && typeof block.refusal === "string") text.push(block.refusal);
        else throw invalid();
      }
    } else if (item?.type === "function_call") {
      if ((item.status !== undefined && item.status !== "completed") ||
          typeof item.call_id !== "string" || !item.call_id || ids.has(item.call_id) ||
          typeof item.name !== "string" || !item.name || typeof item.arguments !== "string") throw invalid();
      ids.add(item.call_id);
      calls.push({ id: item.call_id, type: "function", function: { name: item.name, arguments: item.arguments } });
    } else if (item?.type !== "reasoning") {
      throw invalid();
    }
  }
  if (!text.length && !calls.length) throw invalid();
  const { input_tokens, output_tokens, total_tokens } = response.usage ?? {};
  const cached = response.usage?.input_tokens_details?.cached_tokens;
  const reasoning = response.usage?.output_tokens_details?.reasoning_tokens;
  const usage = [input_tokens, output_tokens, total_tokens].every(n => Number.isSafeInteger(n) && n >= 0)
    ? { inputTokens: input_tokens, outputTokens: output_tokens, totalTokens: total_tokens,
      ...(isTokenCount(cached) && cached <= input_tokens ? { cacheReadTokens: cached } : {}),
      ...(isTokenCount(reasoning) && reasoning <= output_tokens ? { reasoningTokens: reasoning } : {}) }
    : undefined;
  return { role: "assistant", content: text.join(""), ...(calls.length ? { tool_calls: calls } : {}), ...(usage ? { usage } : {}) };
}

export async function readResponsesStream(
  body: ReadableStream<Uint8Array>,
  onText?: (text: string) => void,
): Promise<KernelMessage> {
  let completed: KernelMessage | undefined;
  await readModelEvents(body, data => {
    if (data === "[DONE]") return false;
    const event = JSON.parse(data);
    if (event.type === "response.output_text.delta" || event.type === "response.refusal.delta") {
      if (typeof event.delta !== "string") throw new PublicRuntimeError("Invalid Responses text delta");
      onText?.(event.delta);
    } else if (event.type === "response.completed") {
      completed = completedResponse(event.response);
      return false;
    } else if (["error", "response.failed", "response.incomplete"].includes(event.type)) {
      throw new PublicRuntimeError("Responses generation failed or was incomplete");
    }
  });
  if (!completed) throw new PublicRuntimeError("Responses stream ended without a completed response");
  return completed;
}
