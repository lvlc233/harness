import type { KernelOptions, KernelMessage, ToolCall } from "./runtime";
import { PartialModelError } from "./runtime";
import { providerIdentity, modelEndpoint, openCodeSessionHeader, requestOutputTokens, sendModelRequest, type ProviderConfig } from "./provider";
import { readModelEvents } from "./model-sse";
import { PublicRuntimeError } from "../runtime-contract";
import { isTokenCount } from "../../src/domain/run-usage";
import { projectMessage } from "../session-messages";
import { validateToolCallIdentities } from "./provider-tool-calls";

type Block =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; tool_use_id: string; content: string };

function toolInput(json: string): Record<string, unknown> {
  const input: unknown = JSON.parse(json);
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new Error("Model tool input must be an object");
  return input as Record<string, unknown>;
}

function encodeHistory(history: KernelMessage[]) {
  const system: string[] = [];
  const messages: { role: "user" | "assistant"; content: Block[] }[] = [];
  const append = (role: "user" | "assistant", content: Block[]) => {
    if (!content.length) return;
    const previous = messages.at(-1);
    if (previous?.role === role) previous.content.push(...content);
    else messages.push({ role, content });
  };
  for (const message of history.map(projectMessage)) {
    if (message.role === "system") {
      if (message.content) system.push(message.content);
      continue;
    }
    if (message.role === "tool") {
      if (!message.tool_call_id) throw new Error("Missing tool result ID");
      append("user", [{ type: "tool_result", tool_use_id: message.tool_call_id, content: message.content ?? "" }]);
      continue;
    }
    const blocks: Block[] = message.content ? [{ type: "text", text: message.content }] : [];
    for (const call of message.tool_calls ?? []) {
      blocks.push({ type: "tool_use", id: call.id, name: call.function.name, input: toolInput(call.function.arguments) });
    }
    append(message.role, blocks);
  }
  return { messages, ...(system.length ? { system: system.join("\n\n") } : {}) };
}

export function anthropicProvider(config: ProviderConfig): KernelOptions["generate"] {
  if (config.reasoningEffort !== undefined)
    throw new Error("reasoningEffort requires chat-completions or responses");
  const url = modelEndpoint(config, "/messages");
  const routing = openCodeSessionHeader(url, config.sessionId);
  const go = url.href === "https://opencode.ai/inference/go/anthropic/v1/messages";
  const auth: Record<string, string> = {};
  if (config.apiKey) {
    if (go) auth.authorization = `Bearer ${config.apiKey}`;
    else auth["x-api-key"] = config.apiKey;
  }
  return async (messages, tools, signal, onText, onRetry, _outputSchema, remainingTokens) => {
    const response = await sendModelRequest(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "anthropic-version": "2023-06-01",
        ...routing,
        ...auth,
      },
      body: JSON.stringify({
        model: config.model,
        max_tokens: requestOutputTokens(config.maxTokens, remainingTokens),
        stream: true,
        ...encodeHistory(messages),
        ...(tools.length ? { tools: tools.map(({ name, description, parameters }) =>
          ({ name, description, input_schema: parameters })) } : {}),
      }),
    }, config, signal, onRetry);
    if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream")) {
      await response.body?.cancel();
      throw new PublicRuntimeError("Messages endpoint did not return an SSE stream");
    }
    return readMessages(response.body, onText, { provider: providerIdentity(config.baseUrl), protocol: "anthropic-messages", model: config.model });
  };
}

async function readMessages(body: ReadableStream<Uint8Array>, onText?: (chunk: string) => void, generation?: KernelMessage["generation"]): Promise<KernelMessage> {
  const blocks = new Map<number, { value: Block; json: string; closed: boolean }>();
  let started = false;
  let stopped = false;
  let reason: string | undefined;
  let usage: Record<string, unknown> = {};
  const invalid = () => new PublicRuntimeError("Messages stream incomplete or incompatible");
  await readModelEvents(body, data => {
    const event = JSON.parse(data);
    if (event.type === "error") throw new PublicRuntimeError("Messages service returned a stream error");
    if (event.type === "message_start") {
      if (started) throw invalid();
      started = true;
      if (generation && typeof event.message?.model === "string" && event.message.model) generation.model = event.message.model;
      usage = event.message?.usage ?? {};
    } else if (event.type === "message_delta") {
      if (!started) throw invalid();
      reason = event.delta?.stop_reason ?? reason;
      usage = { ...usage, ...event.usage };
    } else if (event.type === "message_stop") {
      stopped = true;
      return false;
    } else if (["content_block_start", "content_block_delta", "content_block_stop"].includes(event.type)) {
      const index = event.index;
      if (!started || !Number.isSafeInteger(index) || index < 0 || index >= 128) throw invalid();
      const block = blocks.get(index);
      if (event.type === "content_block_start") {
        if (block) throw invalid();
        const value = event.content_block;
        if (value?.type === "text" && typeof value.text === "string") {
          blocks.set(index, { value, json: "", closed: false });
          if (value.text) onText?.(value.text);
        } else if (value?.type === "tool_use" && typeof value.id === "string" &&
          typeof value.name === "string" && value.input && typeof value.input === "object" &&
          !Array.isArray(value.input)) {
          blocks.set(index, { value, json: "", closed: false });
        } else {
          throw new PublicRuntimeError("Unsupported Messages content block");
        }
        return;
      }
      if (!block || block.closed) throw invalid();
      if (event.type === "content_block_stop") {
        block.closed = true;
      } else if (block.value.type === "text" && event.delta?.type === "text_delta" &&
        typeof event.delta.text === "string") {
        block.value.text += event.delta.text;
        onText?.(event.delta.text);
      } else if (block.value.type === "tool_use" && event.delta?.type === "input_json_delta" &&
        typeof event.delta.partial_json === "string") {
        block.json += event.delta.partial_json;
      } else {
        throw invalid();
      }
    }
  });
  if (started && stopped && reason === "max_tokens") {
    const text = [...blocks].sort(([a], [b]) => a - b)
      .flatMap(([, block]) => block.value.type === "text" ? [block.value.text] : []).join("");
    throw new PartialModelError("Model reached its output token limit; increase the configured limit or shorten the request", text, messagesUsage(usage));
  }
  if (!started || !stopped || !["end_turn", "stop_sequence", "tool_use"].includes(reason ?? ""))
    throw invalid();
  let content = "";
  const tool_calls: ToolCall[] = [];
  for (const [, { value, json, closed }] of [...blocks].sort(([a], [b]) => a - b)) {
    if (!closed) throw invalid();
    if (value.type === "text") content += value.text;
    if (value.type === "tool_use") {
      const input = json ? toolInput(json) : value.input;
      tool_calls.push({ id: value.id, type: "function", function: { name: value.name, arguments: JSON.stringify(input) } });
    }
  }
  if ((reason === "tool_use") !== !!tool_calls.length) throw invalid();
  validateToolCallIdentities(tool_calls);
  return {
    role: "assistant", content, stopReason: reason,
    ...(generation ? { generation } : {}),
    usage: messagesUsage(usage),
    ...(tool_calls.length ? { tool_calls } : {}),
  };
}

function messagesUsage(value: Record<string, unknown>): KernelMessage["usage"] {
  const inputs = [value.input_tokens, value.cache_read_input_tokens ?? 0, value.cache_creation_input_tokens ?? 0];
  const output = value.output_tokens;
  if (!inputs.every(isTokenCount) || !isTokenCount(output)) return undefined;
  const input = inputs.reduce((sum, tokens) => sum + tokens, 0);
  if (!isTokenCount(input + output)) return undefined;
  return {
    inputTokens: input, outputTokens: output, totalTokens: input + output,
    ...(value.cache_read_input_tokens != null ? { cacheReadTokens: inputs[1] } : {}),
    ...(value.cache_creation_input_tokens != null ? { cacheWriteTokens: inputs[2] } : {}),
  };
}
