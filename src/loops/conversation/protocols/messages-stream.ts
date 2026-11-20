import { readModelEvents } from "../../../providers/sse";
import { PartialModelError, type ModelStreamObserver } from "../../../providers/model-usage";
import { readMessagesUsage } from "./usage";

type Block = {
  value: Record<string, unknown>;
  json: string;
  closed: boolean;
};

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function invalid(): Error {
  return new Error("Anthropic Messages stream is incompatible");
}

function applyDelta({ value }: Block, delta: Record<string, unknown>, observer: ModelStreamObserver) {
  if (value.type === "text" && delta.type === "text_delta" && typeof delta.text === "string") {
    value.text = (typeof value.text === "string" ? value.text : "") + delta.text;
    if (delta.text) observer.onText?.(delta.text);
  } else if (value.type === "text" && delta.type === "citations_delta" && record(delta.citation)) {
    value.citations = [...(Array.isArray(value.citations) ? value.citations : []), delta.citation];
  } else if (value.type === "thinking" && delta.type === "thinking_delta" && typeof delta.thinking === "string") {
    value.thinking = (typeof value.thinking === "string" ? value.thinking : "") + delta.thinking;
    if (delta.thinking) observer.onReasoning?.(delta.thinking);
  } else if (value.type === "thinking" && delta.type === "signature_delta" && typeof delta.signature === "string") {
    value.signature = (typeof value.signature === "string" ? value.signature : "") + delta.signature;
  } else {
    throw invalid();
  }
}

/** 聚合原生内容块，完整签名和不可见的推理块也会沿用到下一轮。 */
export async function readMessagesStream(body: ReadableStream<Uint8Array>, observer: ModelStreamObserver): Promise<unknown> {
  const blocks = new Map<number, Block>();
  let message: Record<string, unknown> | undefined;
  let stopped = false;
  let usage: Record<string, unknown> = {};
  await readModelEvents(body, data => {
    const event: unknown = JSON.parse(data);
    if (!record(event) || typeof event.type !== "string") throw invalid();
    if (event.type === "error") throw new Error("Anthropic Messages returned a stream error");
    if (event.type === "message_start") {
      if (message || !record(event.message) ||
          (event.message.content !== undefined && (!Array.isArray(event.message.content) || event.message.content.length))) {
        throw invalid();
      }
      message = { ...event.message };
      if (record(message.usage)) usage = { ...message.usage };
    } else if (event.type === "message_delta") {
      if (!message || !record(event.delta)) throw invalid();
      message = { ...message, ...event.delta };
      if (record(event.usage)) usage = { ...usage, ...event.usage };
    } else if (event.type === "message_stop") {
      if (!message) throw invalid();
      stopped = true;
      return false;
    } else if (event.type === "content_block_start" || event.type === "content_block_delta" || event.type === "content_block_stop") {
      const index = event.index;
      if (!message || typeof index !== "number" || !Number.isSafeInteger(index) || index < 0) throw invalid();
      const block = blocks.get(index);
      if (event.type === "content_block_start") {
        const value = event.content_block;
        if (block || !record(value) || typeof value.type !== "string") throw invalid();
        blocks.set(index, { value: { ...value }, json: "", closed: false });
        if (value.type === "text" && typeof value.text === "string" && value.text) observer.onText?.(value.text);
        if (value.type === "thinking" && typeof value.thinking === "string" && value.thinking) observer.onReasoning?.(value.thinking);
        return;
      }
      if (!block || block.closed) throw invalid();
      if (event.type === "content_block_stop") {
        block.closed = true;
      } else {
        const { delta } = event;
        if (!record(delta)) throw invalid();
        if ((block.value.type === "tool_use" || block.value.type === "server_tool_use") &&
            delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
          block.json += delta.partial_json;
        } else {
          applyDelta(block, delta, observer);
        }
      }
    }
  });

  const ordered = [...blocks].sort(([left], [right]) => left - right).map(([, block]) => block);
  const reason = message?.stop_reason;
  if (!stopped || reason === "max_tokens" || ordered.some(block => !block.closed)) {
    const text = ordered.map(({ value }) => value.type === "text" && typeof value.text === "string" ? value.text : "").join("");
    throw new PartialModelError(
      reason === "max_tokens" ? "Anthropic Messages reached the output token limit" : "Anthropic Messages stream ended before the message completed",
      text,
      readMessagesUsage({ usage }),
    );
  }
  if (typeof reason !== "string") throw invalid();
  // 只有明确完成后才解析工具参数，截断的参数不会进入工具执行。
  const content = ordered.map(({ value, json }) => {
    if (!json) return value;
    const input: unknown = JSON.parse(json);
    if (!record(input)) throw invalid();
    return { ...value, input };
  });
  return { ...message, content, usage };
}
