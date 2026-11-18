import type { KernelMessage, KernelTool, ToolCall } from "./runtime";
import { PartialModelError } from "./runtime";
import { PublicRuntimeError } from "../runtime-contract";
import { readModelEvents } from "./model-sse";
import { isTokenCount } from "../../src/domain/run-usage";
import { projectMessage } from "../session-messages";
import { validateToolCallIdentities } from "./provider-tool-calls";

export function responsesInput(messages: KernelMessage[], tools: KernelTool[], identity?: { provider: string; model: string }) {
  const input: object[] = [];
  for (const message of messages.map(projectMessage)) {
    if (identity && message.responsesReplay?.provider === identity.provider && message.responsesReplay.model === identity.model) {
      input.push(...structuredClone(message.responsesReplay.output));
      continue;
    }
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
  const truncated = response?.status === "incomplete" && response.incomplete_details?.reason === "max_output_tokens";
  if ((!truncated && response?.status !== "completed") || !Array.isArray(response.output)) throw invalid();
  const text: string[] = [];
  const calls: ToolCall[] = [];
  for (const item of response.output) {
    if (item?.type === "message" && item.role === "assistant" && Array.isArray(item.content)) {
      if (!truncated && item.status !== "completed") throw invalid();
      for (const block of item.content) {
        if (block?.type === "output_text" && typeof block.text === "string") text.push(block.text);
        else if (block?.type === "refusal" && typeof block.refusal === "string") text.push(block.refusal);
        else throw invalid();
      }
    } else if (item?.type === "function_call") {
      if (truncated) continue;
      if ((item.status !== undefined && item.status !== "completed") ||
          typeof item.call_id !== "string" || typeof item.name !== "string" ||
          typeof item.arguments !== "string") throw invalid();
      calls.push({ id: item.call_id, type: "function", function: { name: item.name, arguments: item.arguments } });
    } else if (item?.type !== "reasoning") {
      throw invalid();
    }
  }
  if (!truncated && !text.length && !calls.length) throw invalid();
  validateToolCallIdentities(calls);
  const { input_tokens, output_tokens, total_tokens } = response.usage ?? {};
  const cached = response.usage?.input_tokens_details?.cached_tokens;
  const reasoning = response.usage?.output_tokens_details?.reasoning_tokens;
  const usage = [input_tokens, output_tokens, total_tokens].every(n => Number.isSafeInteger(n) && n >= 0)
    ? { inputTokens: input_tokens, outputTokens: output_tokens, totalTokens: total_tokens,
      ...(isTokenCount(cached) && cached <= input_tokens ? { cacheReadTokens: cached } : {}),
      ...(isTokenCount(reasoning) && reasoning <= output_tokens ? { reasoningTokens: reasoning } : {}) }
    : undefined;
  if (truncated) throw new PartialModelError("Model reached its output token limit; increase the configured limit or shorten the request", text.join(""), usage);
  return { role: "assistant", content: text.join(""), stopReason: calls.length ? "tool_calls" : "stop",
    ...(response.output.some((item: any) => item.type === "reasoning") ? { responsesReplay: { provider: "", model: "", output: structuredClone(response.output) } } : {}), ...(calls.length ? { tool_calls: calls } : {}), ...(usage ? { usage } : {}) };
}

export async function readResponsesStream(
  body: ReadableStream<Uint8Array>,
  onText?: (text: string) => void,
  onReasoning?: (text: string) => void,
  generation?: KernelMessage["generation"],
): Promise<KernelMessage> {
  let completed: KernelMessage | undefined;
  let reasoned = false;
  await readModelEvents(body, data => {
    if (data === "[DONE]") return false;
    const event = JSON.parse(data);
    if (event.type === "response.output_text.delta" || event.type === "response.refusal.delta") {
      if (typeof event.delta !== "string") throw new PublicRuntimeError("Invalid Responses text delta");
      onText?.(event.delta);
    } else if (event.type === "response.reasoning_summary_text.delta" || event.type === "response.reasoning_text.delta") {
      if (typeof event.delta !== "string") throw new PublicRuntimeError("Invalid Responses reasoning delta");
      if (event.delta) {
        reasoned = true;
        onReasoning?.(event.delta);
      }
    } else if (event.type === "response.completed") {
      completed = completedResponse(event.response);
      if (generation) completed.generation = { ...generation, model: typeof event.response.model === "string" && event.response.model ? event.response.model : generation.model };
      if (!reasoned && onReasoning) {
        const summary = reasoningSummary(event.response);
        if (summary) onReasoning(summary);
      }
      return false;
    } else if (event.type === "response.incomplete") {
      completedResponse(event.response);
      throw new PublicRuntimeError("Responses generation failed or was incomplete");
    } else if (["error", "response.failed"].includes(event.type)) {
      throw new PublicRuntimeError("Responses generation failed or was incomplete");
    }
  });
  if (!completed) throw new PublicRuntimeError("Responses stream ended without a completed response");
  return completed;
}

/** Reasoning summaries are optional provider output; absence is not an error. */
function reasoningSummary(response: any): string {
  const parts: string[] = [];
  for (const item of Array.isArray(response?.output) ? response.output : [])
    if (item?.type === "reasoning" && Array.isArray(item.summary))
      for (const part of item.summary)
        if (part?.type === "summary_text" && typeof part.text === "string" && part.text) parts.push(part.text);
  return parts.join("\n\n");
}
