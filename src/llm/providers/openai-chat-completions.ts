/**
 * Chat Completions 协议：条目编成 messages，回复解成条目。
 */
import type { ToolCall, ToolDefinition } from "../../tools/contract";
import { toolCallId } from "../../ids/index.ts";
import { readChatStream } from "./chat-stream";
import { toolResultText, type ModelItem, type ModelProtocol, type ModelReply } from "./contract";
import { PartialModelError } from "./model-usage";
import { readChatUsage } from "./usage";

type Wire = Record<string, unknown>;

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
    return { id: toolCallId(id), name, input: JSON.parse(raw) };
  } catch {
    // 调用可继续关联结果，参数解析错误由调用方回传给模型。
    return { id: toolCallId(id), name, input: raw, inputError: "Function arguments are not valid JSON" };
  }
}

function declareTool(definition: ToolDefinition): Wire {
  const { name, description, input } = definition;
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name))
    throw new Error(`Chat Completions 不接受工具名 "${name}"`);
  if (input.kind !== "json" || input.schema["type"] !== "object")
    throw new Error(`Chat Completions 只接受参数为 JSON 对象的工具："${name}"`);
  return { type: "function", function: { name, description, parameters: input.schema } };
}

function functionCall(call: ToolCall): Wire {
  return {
    id: call.id,
    type: "function",
    function: {
      name: call.name,
      arguments: typeof call.input === "string" ? call.input : JSON.stringify(call.input),
    },
  };
}

function message(item: ModelItem): Wire | undefined {
  switch (item.kind) {
    case "text":
      return { role: item.from === "outside" ? "user" : "assistant", content: item.text };
    case "tool-call":
      return { role: "assistant", content: null, tool_calls: [functionCall(item.call)] };
    case "tool-result":
      return { role: "tool", tool_call_id: item.call.id, content: toolResultText(item.value) };
    case "native":
      // 协议自己的消息，原样带回去。
      return item.protocol === "chat-completions" ? (item.value as Wire) : undefined;
  }
}

export const openAIChatCompletionsProtocol: ModelProtocol = {
  id: "chat-completions",

  encode(request, stream) {
    const messages: Wire[] = [];
    if (request.instructions !== undefined) messages.push({ role: "system", content: request.instructions });
    for (const item of request.items) {
      const built = message(item);
      if (built) messages.push(built);
    }
    const tools = (request.tools ?? []).map(declareTool);
    return {
      messages,
      ...(tools.length > 0 ? { tools } : {}),
      ...(stream ? { stream_options: { include_usage: true } } : {}),
      ...(request.maxOutputTokens !== undefined ? { max_completion_tokens: request.maxOutputTokens } : {}),
      ...(request.reasoningEffort !== undefined ? { reasoning_effort: request.reasoningEffort } : {}),
      ...(request.outputSchema
        ? { response_format: { type: "json_schema", json_schema: { strict: true, ...request.outputSchema } } }
        : {}),
    };
  },

  decode(payload): ModelReply {
    const choice: unknown = object(payload) && Array.isArray(payload.choices) ? payload.choices[0] : undefined;
    if (!object(choice)) throw new Error("Chat Completions returned no choice");
    const { finish_reason: finish, message: reply } = choice;
    if (finish === "length") {
      // 截断时只保留已生成的文字，未完成的工具参数不参与解码。
      const content = object(reply) && typeof reply.content === "string" ? reply.content : "";
      const refusal = object(reply) && typeof reply.refusal === "string" ? reply.refusal : "";
      throw new PartialModelError("Chat Completions reached the output token limit", content + refusal, readChatUsage(payload));
    }
    if (finish === "content_filter") throw new Error("Chat Completions response was filtered");
    if ((finish !== "stop" && finish !== "tool_calls") || !object(reply) || reply.role !== "assistant") {
      throw new Error("Chat Completions response did not complete");
    }
    const { content, refusal, tool_calls: rawCalls } = reply;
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
      return { kind: "final", text: (content ?? "") + (refusal ?? "") };
    }
    if (refusal) throw new Error("Chat Completions refusal cannot include tool calls");
    if (new Set(wireCalls.map(call => call.id)).size !== wireCalls.length) {
      throw new Error("Chat Completions repeated a tool call ID");
    }
    // 续接只带回客户端可发送的 assistant 消息，并保留原始参数字符串。
    return {
      kind: "tool-calls",
      calls: wireCalls.map(decodeCall),
      continuation: [{
        kind: "native",
        protocol: "chat-completions",
        value: { role: "assistant", content: content ?? null, tool_calls: wireCalls },
      }],
    };
  },

  readStream: readChatStream,
  readUsage: readChatUsage,
};
