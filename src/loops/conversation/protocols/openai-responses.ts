import type { ConversationCodec } from "../codec";
import type { ToolCall } from "../../../contract/tool";
import { PartialModelError } from "../../../providers/model-usage";
import { readResponsesUsage } from "./usage";

function object(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

/** 从未完成的响应中提取可展示的文字，跳过未完成的工具调用。 */
export function incompleteResponsesError(response: unknown, streamedText = ""): PartialModelError {
  const parts: string[] = [];
  if (object(response) && Array.isArray(response.output)) {
    for (const item of response.output) {
      if (!object(item) || item.type !== "message" || item.role !== "assistant" || !Array.isArray(item.content)) continue;
      for (const part of item.content) {
        if (!object(part)) continue;
        if (part.type === "output_text" && typeof part.text === "string") parts.push(part.text);
        if (part.type === "refusal" && typeof part.refusal === "string") parts.push(part.refusal);
      }
    }
  }
  const details = object(response) ? response.incomplete_details : undefined;
  const message = object(details) && details.reason === "max_output_tokens"
    ? "Responses reached the output token limit"
    : "Responses generation was incomplete";
  return new PartialModelError(message, parts.join("") || streamedText, readResponsesUsage(response));
}

function decodeCall(item: Record<string, unknown>): ToolCall {
  if ((item.status !== undefined && item.status !== "completed") ||
      typeof item.call_id !== "string" || !item.call_id.trim() ||
      typeof item.name !== "string" || !item.name.trim()) {
    throw new Error("OpenAI Responses returned an invalid tool call");
  }
  const { call_id: id, name } = item;
  if (item.type === "custom_tool_call") {
    if (typeof item.input !== "string") throw new Error("OpenAI Responses returned invalid custom tool input");
    return { id, name, input: item.input, native: "custom" };
  }

  if (typeof item.arguments !== "string") throw new Error("OpenAI Responses returned invalid function arguments");
  try {
    return { id, name, input: JSON.parse(item.arguments), native: "function" };
  } catch {
    // 调用仍有可用 ID，交给调度层返回可供模型纠正的参数错误。
    return { id, name, input: item.arguments, inputError: "Function arguments are not valid JSON", native: "function" };
  }
}

/** Responses 协议可直接调用文本工具。具体模型可在绑定时关闭该能力。 */
export function createOpenAIResponsesCodec({ customTools = true } = {}): ConversationCodec {
  return {
    declare({ name, description, input }) {
      if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name)) return { type: "unsupported", reason: "Invalid OpenAI tool name" };
      if (input.kind === "text") {
        return customTools
          ? { type: "supported", value: { type: "custom", name, description } }
          : { type: "unsupported", reason: "This OpenAI target does not support custom text tools" };
      }
      if (input.schema.type !== "object") {
        return { type: "unsupported", reason: "OpenAI function tools require a JSON object input schema" };
      }
      // 保留工具定义的原始约束，参数仍由本地执行入口校验。
      return { type: "supported", value: { type: "function", name, description, parameters: input.schema, strict: false } };
    },
    user: content => ({ role: "user", content }),
    request: (input, tools) => ({ input, ...(tools.length ? { tools } : {}) }),
    decode(response) {
      if (object(response) && response.status === "incomplete") throw incompleteResponsesError(response);
      if (!object(response) || response.status !== "completed" || !Array.isArray(response.output)) {
        throw new Error("OpenAI Responses did not complete");
      }
      const calls: ToolCall[] = [];
      const ids = new Set<string>();
      const text: string[] = [];
      for (const item of response.output) {
        if (!object(item) || typeof item.type !== "string") throw new Error("Invalid OpenAI Responses output item");
        if (item.type === "function_call" || item.type === "custom_tool_call") {
          const call = decodeCall(item);
          if (ids.has(call.id)) throw new Error("OpenAI Responses repeated a tool call ID");
          ids.add(call.id);
          calls.push(call);
        } else if (item.type === "message") {
          if (item.role !== "assistant" || (item.status !== undefined && item.status !== "completed") ||
              !Array.isArray(item.content)) {
            throw new Error("Invalid OpenAI Responses assistant message");
          }
          for (const block of item.content) {
            if (object(block) && block.type === "output_text" && typeof block.text === "string") text.push(block.text);
            else if (object(block) && block.type === "refusal" && typeof block.refusal === "string") text.push(block.refusal);
            else throw new Error("Unsupported OpenAI Responses message content");
          }
        } else if (item.type !== "reasoning") {
          throw new Error(`Unsupported OpenAI Responses output item: ${item.type}`);
        }
      }
      const [first, ...rest] = calls;
      if (first) {
        // 按原顺序带回推理、消息和工具调用块，包括各块的原生元数据。
        return { type: "tool-calls", calls: [first, ...rest], continuation: structuredClone(response.output) };
      }
      if (!text.length) throw new Error("OpenAI Responses returned no final text");
      return { type: "final", value: text.join("") };
    },
    result(call, value) {
      if (call.native !== "function" && call.native !== "custom") {
        throw new Error("Missing OpenAI Responses tool call type");
      }
      const output = typeof value === "string" ? value : JSON.stringify(value);
      if (output === undefined) throw new Error("OpenAI Responses tool output must be text or JSON");
      return {
        type: call.native === "custom" ? "custom_tool_call_output" : "function_call_output",
        call_id: call.id,
        output,
      };
    },
  };
}

export const openAIResponsesCodec = createOpenAIResponsesCodec();
