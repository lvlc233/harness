/**
 * OpenAI Responses 协议：条目编成 input 数组，回复解成条目。
 *
 * 推理项这类续接内容作为 native 原样带回，下一轮再原样交给它。
 */
import type { ToolCall, ToolDefinition } from "../../tools/contract";
import { toolCallId } from "../../ids/index.ts";
import {
  toolResultText,
  type ModelItem,
  type ModelProtocol,
  type ModelReply,
} from "./contract";
import { PartialModelError } from "./model-usage";
import { readResponsesStream } from "./responses-stream";
import { readResponsesUsage } from "./usage";

type Wire = Record<string, unknown>;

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
    return { id: toolCallId(id), name, input: item.input, native: "custom" };
  }

  if (typeof item.arguments !== "string") throw new Error("OpenAI Responses returned invalid function arguments");
  try {
    return { id: toolCallId(id), name, input: JSON.parse(item.arguments), native: "function" };
  } catch {
    // 调用仍有可用 ID，交给调用方返回可供模型纠正的参数错误。
    return { id: toolCallId(id), name, input: item.arguments, inputError: "Function arguments are not valid JSON", native: "function" };
  }
}

function toolItem(tool: ToolDefinition, customTools: boolean): Wire {
  const { name, description, input } = tool;
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name)) throw new Error(`OpenAI Responses 不接受工具名 "${name}"`);
  if (input.kind === "text") {
    if (!customTools) throw new Error(`这个 OpenAI Responses 目标不支持文本工具："${name}"`);
    return { type: "custom", name, description };
  }
  if (input.schema["type"] !== "object")
    throw new Error(`OpenAI Responses 只接受参数为 JSON 对象的工具："${name}"`);
  return { type: "function", name, description, parameters: input.schema, strict: false };
}

function inputItem(item: ModelItem): Wire | undefined {
  switch (item.kind) {
    case "text":
      return item.from === "outside"
        ? { type: "message", role: "user", content: [{ type: "input_text", text: item.text }] }
        : { type: "message", role: "assistant", content: [{ type: "output_text", text: item.text }] };
    case "tool-call":
      return {
        type: "function_call",
        call_id: item.call.id,
        name: item.call.name,
        arguments: typeof item.call.input === "string" ? item.call.input : JSON.stringify(item.call.input),
      };
    case "tool-result":
      return {
        type: item.call.native === "custom" ? "custom_tool_call_output" : "function_call_output",
        call_id: item.call.id,
        output: toolResultText(item.value),
      };
    case "native":
      // 别的协议留下的续接片段，这里只能丢掉。
      return item.protocol === "responses" ? (item.value as Wire) : undefined;
  }
}

/** Responses 协议可直接调用文本工具。具体目标可在绑定时关闭该能力。 */
export function createOpenAIResponsesProtocol({ customTools = true } = {}): ModelProtocol {
  return {
    id: "responses",

    encode(request) {
      const tools = (request.tools ?? []).map(tool => toolItem(tool, customTools));
      return {
        ...(request.instructions === undefined ? {} : { instructions: request.instructions }),
        input: request.items.flatMap(item => {
          const built = inputItem(item);
          return built === undefined ? [] : [built];
        }),
        // 本地重传历史时，模型需要在响应中返回可续接的推理项。
        store: false,
        include: ["reasoning.encrypted_content"],
        ...(tools.length > 0 ? { tools } : {}),
        ...(request.maxOutputTokens === undefined ? {} : { max_output_tokens: request.maxOutputTokens }),
        ...(request.reasoningEffort === undefined ? {} : { reasoning: { effort: request.reasoningEffort } }),
        ...(request.outputSchema === undefined
          ? {}
          : { text: { format: { type: "json_schema", strict: true, ...request.outputSchema } } }),
      };
    },

    decode(payload): ModelReply {
      if (object(payload) && payload.status === "incomplete") throw incompleteResponsesError(payload);
      if (!object(payload) || payload.status !== "completed" || !Array.isArray(payload.output)) {
        throw new Error("OpenAI Responses did not complete");
      }
      const calls: ToolCall[] = [];
      const ids = new Set<string>();
      const text: string[] = [];
      for (const item of payload.output) {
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
      if (calls.length > 0) {
        // 按原顺序带回推理、消息和工具调用块，下一轮原样交给它。
        return {
          kind: "tool-calls",
          calls,
          continuation: payload.output.map(item => ({ kind: "native" as const, protocol: "responses", value: item })),
        };
      }
      if (text.length === 0) throw new Error("OpenAI Responses returned no final text");
      return { kind: "final", text: text.join("") };
    },

    readStream: readResponsesStream,
    readUsage: readResponsesUsage,
  };
}

export const openAIResponsesProtocol: ModelProtocol = createOpenAIResponsesProtocol();
