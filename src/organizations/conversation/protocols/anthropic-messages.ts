import type { ConversationCodec, ModelTurn } from "../codec";
import type { ToolCall } from "../../../contract/tool";
import { PartialModelError } from "../../../providers/model-usage";
import { readMessagesUsage } from "./usage";

type Message = {
  role: "user" | "assistant";
  content: readonly unknown[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMessage(value: unknown): value is Message {
  return isRecord(value) &&
    (value.role === "user" || value.role === "assistant") &&
    Array.isArray(value.content);
}

function decode(response: unknown): ModelTurn {
  if (!isRecord(response) || !Array.isArray(response.content)) {
    throw new Error("Invalid Anthropic Messages response");
  }
  if (response.stop_reason === "max_tokens") {
    // 截断响应里的工具块可能只生成了一部分。先提取文字，再终止本轮。
    const partialText = response.content.map((block: unknown) =>
      isRecord(block) && block.type === "text" && typeof block.text === "string" ? block.text : "",
    ).join("");
    throw new PartialModelError("Anthropic Messages reached the output token limit", partialText, readMessagesUsage(response));
  }
  const text: string[] = [];
  const calls: ToolCall[] = [];
  const ids = new Set<string>();
  for (const block of response.content) {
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
      id, name, input,
      ...(!isRecord(input) && { inputError: "Anthropic tool input must be an object" }),
    });
  }

  const [first, ...rest] = calls;
  if (response.stop_reason === "tool_use" && first) {
    return {
      type: "tool-calls",
      calls: [first, ...rest],
      // 保持服务端返回的块与顺序，保留下一轮所需的推理签名。
      continuation: [{ role: "assistant", content: response.content } satisfies Message],
    };
  }
  if (!first && (response.stop_reason === "end_turn" || response.stop_reason === "stop_sequence")) {
    return { type: "final", value: text.join("") };
  }
  throw new Error(`Unsupported or incomplete Anthropic turn: ${String(response.stop_reason)}`);
}

/** Anthropic Messages 的工具声明、调用和结果编解码。 */
export const anthropicMessagesCodec: ConversationCodec = {
  declare(tool) {
    if (tool.input.kind !== "json" || tool.input.schema.type !== "object") {
      return { type: "unsupported", reason: "Anthropic client tools require a JSON object input schema" };
    }
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(tool.name)) {
      return { type: "unsupported", reason: "Tool name is incompatible with Anthropic Messages" };
    }
    const schema = tool.input.schema;
    if (["oneOf", "anyOf", "allOf"].some(keyword => Object.hasOwn(schema, keyword))) {
      return { type: "unsupported", reason: "Anthropic tool input schemas do not support root combinators" };
    }
    return { type: "supported", value: { name: tool.name, description: tool.description, input_schema: schema } };
  },
  user(input) {
    return { role: "user", content: [{ type: "text", text: input }] } satisfies Message;
  },
  decode,
  result(call, value) {
    const content = typeof value === "string" ? value : JSON.stringify(value ?? null);
    if (content === undefined) throw new Error("Anthropic tool result is not serializable");
    return {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: call.id, content }],
    } satisfies Message;
  },
  request(input, tools) {
    const messages: Message[] = [];
    for (const item of input) {
      if (!isMessage(item)) throw new Error("Invalid Anthropic request message");
      const previous = messages.at(-1);
      if (previous?.role === item.role) {
        // 一轮中的多条工具结果属于同一条 user 消息。
        previous.content = [...previous.content, ...item.content];
      } else {
        messages.push({ role: item.role, content: item.content });
      }
    }
    return { messages, ...(tools.length > 0 && { tools }) };
  },
};
