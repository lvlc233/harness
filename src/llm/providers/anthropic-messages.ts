/**
 * Anthropic Messages 协议：条目合并成 user/assistant 消息，回复解成条目。
 */
import type { ToolCall, ToolDefinition } from "../../tools/contract";
import { toolCallId } from "../../ids/index.ts";
import {
  toolResultText,
  type ModelItem,
  type ModelProtocol,
  type ModelReply,
} from "./contract";
import { readMessagesStream } from "./messages-stream";
import { PartialModelError } from "./model-usage";
import { readMessagesUsage } from "./usage";

type Message = {
  role: "user" | "assistant";
  content: readonly unknown[];
};

type Wire = Record<string, unknown>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMessage(value: unknown): value is Message {
  return isRecord(value) &&
    (value.role === "user" || value.role === "assistant") &&
    Array.isArray(value.content);
}

function decode(payload: unknown): ModelReply {
  if (!isRecord(payload) || !Array.isArray(payload.content)) {
    throw new Error("Invalid Anthropic Messages response");
  }
  if (payload.stop_reason === "max_tokens") {
    // 截断响应里的工具块可能只生成了一部分。先提取文字，再终止本轮。
    const partialText = payload.content.map((block: unknown) =>
      isRecord(block) && block.type === "text" && typeof block.text === "string" ? block.text : "",
    ).join("");
    throw new PartialModelError("Anthropic Messages reached the output token limit", partialText, readMessagesUsage(payload));
  }
  const text: string[] = [];
  const calls: ToolCall[] = [];
  const ids = new Set<string>();
  for (const block of payload.content) {
    if (!isRecord(block) || typeof block.type !== "string") {
      throw new Error("Invalid Anthropic content block");
    }
    if (block.type === "text") {
      if (typeof block.text !== "string") throw new Error("Invalid Anthropic text block");
      text.push(block.text);
    }
    // 厂商自行执行的 server_tool_use 等内容由协议保留，不交给本地执行。
    if (block.type !== "tool_use") continue;
    const { id, name, input } = block;
    if (typeof id !== "string" || !id.trim() || typeof name !== "string" || !name.trim() || ids.has(id)) {
      throw new Error("Invalid or repeated Anthropic tool call identity");
    }
    ids.add(id);
    calls.push({
      id: toolCallId(id), name, input,
      ...(!isRecord(input) && { inputError: "Anthropic tool input must be an object" }),
    });
  }

  if (payload.stop_reason === "tool_use" && calls.length > 0) {
    return {
      kind: "tool-calls",
      calls,
      // 保持服务端返回的块与顺序，保留下一轮所需的推理签名。
      continuation: [{
        kind: "native",
        protocol: "anthropic-messages",
        value: { role: "assistant", content: payload.content } satisfies Message,
      }],
    };
  }
  if (calls.length === 0 && (payload.stop_reason === "end_turn" || payload.stop_reason === "stop_sequence")) {
    return { kind: "final", text: text.join("") };
  }
  throw new Error(`Unsupported or incomplete Anthropic turn: ${String(payload.stop_reason)}`);
}

function declareTool(tool: ToolDefinition): Wire {
  if (tool.input.kind !== "json" || tool.input.schema["type"] !== "object") {
    throw new Error(`Anthropic 只接受参数为 JSON 对象的客户端工具："${tool.name}"`);
  }
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(tool.name)) {
    throw new Error(`工具名 "${tool.name}" 不能用于 Anthropic Messages`);
  }
  const schema = tool.input.schema;
  if (["oneOf", "anyOf", "allOf"].some(keyword => Object.hasOwn(schema, keyword))) {
    throw new Error(`Anthropic 的工具参数不支持根层组合器："${tool.name}"`);
  }
  return { name: tool.name, description: tool.description, input_schema: schema };
}

function blocksFor(item: ModelItem): { role: Message["role"]; content: readonly unknown[] } | undefined {
  switch (item.kind) {
    case "text":
      return { role: item.from === "outside" ? "user" : "assistant", content: [{ type: "text", text: item.text }] };
    case "tool-call":
      return {
        role: "assistant",
        content: [{
          type: "tool_use",
          id: item.call.id,
          name: item.call.name,
          input: item.call.input,
        }],
      };
    case "tool-result":
      return {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: item.call.id, content: toolResultText(item.value) }],
      };
    case "native": {
      // 别的协议留下的续接片段，这里只能丢掉。
      if (item.protocol !== "anthropic-messages") return undefined;
      if (!isMessage(item.value)) throw new Error("Invalid Anthropic native item");
      return { role: item.value.role, content: item.value.content };
    }
  }
}

/** Anthropic Messages 的工具声明、调用和结果编解码。 */
export const anthropicMessagesProtocol: ModelProtocol = {
  id: "anthropic-messages",

  encode(request) {
    if (request.maxOutputTokens === undefined)
      throw new TypeError("Anthropic Messages requires an output token limit");
    if (request.reasoningEffort !== undefined || request.outputSchema !== undefined)
      throw new TypeError("This Anthropic Messages adapter does not support these request options");

    const messages: Message[] = [];
    for (const item of request.items) {
      const built = blocksFor(item);
      if (!built) continue;
      const { role, content } = built;
      const previous = messages.at(-1);
      if (previous?.role === role) {
        // 一轮中的多条工具结果属于同一条消息。
        previous.content = [...previous.content, ...content];
      } else {
        messages.push({ role, content });
      }
    }

    const tools = (request.tools ?? []).map(declareTool);
    return {
      ...(request.instructions === undefined ? {} : { system: request.instructions }),
      messages,
      max_tokens: request.maxOutputTokens,
      ...(tools.length > 0 ? { tools } : {}),
    };
  },

  decode,

  readStream: readMessagesStream,
  readUsage: readMessagesUsage,
};
