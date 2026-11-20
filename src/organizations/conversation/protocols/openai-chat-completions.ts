import type { ConversationCodec } from "../codec";
import type { ToolCall } from "../../../contract/tool";
import { PartialModelError } from "../../../providers/model-usage";
import { readChatUsage } from "./usage";

type FunctionCall = {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
};

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readFunctionCall(value: unknown): FunctionCall {
  if (!object(value) || value.type !== "function" || typeof value.id !== "string" ||
      !value.id.trim() || !object(value.function) || typeof value.function.name !== "string" ||
      !value.function.name.trim() || typeof value.function.arguments !== "string") {
    throw new Error("Chat Completions returned an invalid function call");
  }
  return {
    id: value.id,
    type: "function",
    function: { name: value.function.name, arguments: value.function.arguments },
  };
}

function decodeCall(call: FunctionCall): ToolCall {
  const { id, function: { name, arguments: raw } } = call;
  try {
    return { id, name, input: JSON.parse(raw) };
  } catch {
    // 调用可继续关联结果，参数解析错误由调度器回传给模型。
    return { id, name, input: raw, inputError: "Function arguments are not valid JSON" };
  }
}

/** Chat Completions 完整 JSON 响应的函数工具协议。 */
export const openAIChatCompletionsCodec: ConversationCodec = {
  declare({ name, description, input }) {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name)) {
      return { type: "unsupported", reason: "Invalid Chat Completions tool name" };
    }
    if (input.kind !== "json" || input.schema.type !== "object") {
      return { type: "unsupported", reason: "This Chat Completions codec supports JSON object function tools only" };
    }
    return { type: "supported", value: { type: "function", function: { name, description, parameters: input.schema } } };
  },
  user: content => ({ role: "user", content }),
  request: (messages, tools) => ({ messages, ...(tools.length ? { tools } : {}) }),
  decode(response) {
    const choice: unknown = object(response) && Array.isArray(response.choices) ? response.choices[0] : undefined;
    if (!object(choice)) throw new Error("Chat Completions returned no choice");
    const { finish_reason: finish, message } = choice;
    if (finish === "length") {
      // 截断时只保留已生成的文字，未完成的工具参数不参与解码。
      const content = object(message) && typeof message.content === "string" ? message.content : "";
      const refusal = object(message) && typeof message.refusal === "string" ? message.refusal : "";
      throw new PartialModelError("Chat Completions reached the output token limit", content + refusal, readChatUsage(response));
    }
    if (finish === "content_filter") throw new Error("Chat Completions response was filtered");
    if ((finish !== "stop" && finish !== "tool_calls") || !object(message) || message.role !== "assistant") {
      throw new Error("Chat Completions response did not complete");
    }
    const { content, refusal, tool_calls: rawCalls } = message;
    if ((content != null && typeof content !== "string") ||
        (refusal != null && typeof refusal !== "string") ||
        (rawCalls !== undefined && !Array.isArray(rawCalls))) {
      throw new Error("Chat Completions returned an invalid assistant message");
    }
    const wireCalls = (rawCalls ?? []).map(readFunctionCall);
    if ((finish === "tool_calls") !== (wireCalls.length > 0)) {
      throw new Error("Chat Completions finish reason does not match its tool calls");
    }
    if (wireCalls.length === 0) {
      if (content == null && refusal == null) throw new Error("Chat Completions returned no final text");
      return { type: "final", value: (content ?? "") + (refusal ?? "") };
    }
    if (refusal) throw new Error("Chat Completions refusal cannot include tool calls");
    if (new Set(wireCalls.map(call => call.id)).size !== wireCalls.length) {
      throw new Error("Chat Completions repeated a tool call ID");
    }
    const [first, ...rest] = wireCalls;
    // 续接只带回客户端可发送的 assistant 字段，并保留原始参数字符串。
    return {
      type: "tool-calls",
      calls: [decodeCall(first), ...rest.map(decodeCall)],
      continuation: [{ role: "assistant", content: content ?? null, tool_calls: wireCalls }],
    };
  },
  result(call, value) {
    const content = typeof value === "string" ? value : JSON.stringify(value);
    if (content === undefined) throw new Error("Chat Completions tool output must be text or JSON");
    return { role: "tool", tool_call_id: call.id, content };
  },
};
