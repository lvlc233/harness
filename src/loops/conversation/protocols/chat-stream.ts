import { readModelEvents } from "../../../providers/sse";
import { PartialModelError, type ModelStreamObserver } from "../../../providers/model-usage";
import { readChatUsage } from "./usage";

type FunctionCall = {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
};

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function appendCall(calls: Map<number, FunctionCall>, part: unknown) {
  if (!record(part) || typeof part.index !== "number" || !Number.isSafeInteger(part.index) ||
      part.index < 0 || (part.type != null && part.type !== "function") ||
      (part.id != null && typeof part.id !== "string") ||
      (part.function != null && !record(part.function))) {
    throw new Error("Chat Completions returned an invalid tool call delta");
  }
  const name = part.function?.name;
  const args = part.function?.arguments;
  if ((name != null && typeof name !== "string") || (args != null && typeof args !== "string")) {
    throw new Error("Chat Completions returned invalid function arguments");
  }
  const call = calls.get(part.index) ?? { id: "", type: "function", function: { name: "", arguments: "" } };
  call.id += part.id ?? "";
  call.function.name += name ?? "";
  call.function.arguments += args ?? "";
  calls.set(part.index, call);
}

/** 将第一条选择的流拼成完整响应，由已有 codec 校验并解码工具。 */
export async function readChatStream(body: ReadableStream<Uint8Array>, observer: ModelStreamObserver): Promise<unknown> {
  const calls = new Map<number, FunctionCall>();
  let content: string | null = null;
  let refusal: string | null = null;
  let finish: string | undefined;
  let model: string | undefined;
  let usage: Record<string, unknown> | undefined;
  await readModelEvents(body, data => {
    if (data === "[DONE]") return false;
    const event: unknown = JSON.parse(data);
    if (!record(event) || event.error || !Array.isArray(event.choices)) {
      throw new Error("Chat Completions returned an invalid stream event");
    }
    // 用量可能在 choices 为空的最后一条事件中单独返回。
    if (record(event.usage)) usage = event.usage;
    if (typeof event.model === "string" && event.model) model = event.model;
    const choice: unknown = event.choices.find((item: unknown, position: number) =>
      record(item) && (item.index === 0 || (item.index === undefined && position === 0)));
    if (!record(choice)) return;
    if (finish !== undefined) throw new Error("Chat Completions returned content after its finish reason");
    if (!record(choice.delta)) throw new Error("Chat Completions returned an invalid message delta");
    const { delta } = choice;
    if ((delta.role != null && delta.role !== "assistant") ||
        (delta.content != null && typeof delta.content !== "string") ||
        (delta.refusal != null && typeof delta.refusal !== "string") ||
        (delta.tool_calls != null && !Array.isArray(delta.tool_calls)) ||
        (choice.finish_reason != null && typeof choice.finish_reason !== "string")) {
      throw new Error("Chat Completions returned an invalid assistant delta");
    }
    const reasoning = typeof delta.reasoning_content === "string" && delta.reasoning_content
      ? delta.reasoning_content
      : typeof delta.reasoning === "string" ? delta.reasoning : undefined;
    if (reasoning) observer.onReasoning?.(reasoning);
    if (typeof delta.content === "string") {
      content = (content ?? "") + delta.content;
      if (delta.content) observer.onText?.(delta.content);
    }
    if (typeof delta.refusal === "string") {
      refusal = (refusal ?? "") + delta.refusal;
      if (delta.refusal) observer.onText?.(delta.refusal);
    }
    for (const part of delta.tool_calls ?? []) appendCall(calls, part);
    if (typeof choice.finish_reason === "string") finish = choice.finish_reason;
  });

  if (finish === "length" || finish === undefined) {
    throw new PartialModelError(
      finish === "length" ? "Chat Completions reached the output token limit" : "Chat Completions stream ended before its finish reason",
      (content ?? "") + (refusal ?? ""),
      readChatUsage({ usage }),
    );
  }
  const toolCalls = [...calls].sort(([left], [right]) => left - right).map(([, call]) => call);
  return {
    choices: [{ finish_reason: finish, message: {
      role: "assistant", content, ...(refusal !== null && { refusal }), ...(toolCalls.length > 0 && { tool_calls: toolCalls }),
    } }],
    ...(usage && { usage }),
    ...(model && { model }),
  };
}
