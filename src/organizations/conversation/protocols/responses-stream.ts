import { readModelEvents } from "../../../providers/sse";
import { PartialModelError, type ModelStreamObserver } from "../../../providers/model-usage";
import { incompleteResponsesError } from "./openai-responses";

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function reasoningSummary(output: readonly unknown[]): string {
  const parts: string[] = [];
  for (const item of output) {
    if (!record(item) || item.type !== "reasoning" || !Array.isArray(item.summary)) continue;
    for (const part of item.summary) {
      if (record(part) && part.type === "summary_text" && typeof part.text === "string" && part.text) {
        parts.push(part.text);
      }
    }
  }
  return parts.join("\n\n");
}

/** 文本增量仅用于观察。工具调用和续接数据以完成事件中的原始响应为准。 */
export async function readResponsesStream(body: ReadableStream<Uint8Array>, observer: ModelStreamObserver) {
  let completed: Record<string, unknown> | undefined;
  const text: string[] = [];
  let reportedReasoning = false;
  await readModelEvents(body, data => {
    if (data === "[DONE]") return false;
    const event: unknown = JSON.parse(data);
    if (!record(event) || typeof event.type !== "string") throw new Error("Invalid Responses stream event");
    switch (event.type) {
      case "response.output_text.delta":
      case "response.refusal.delta":
        if (typeof event.delta !== "string") throw new Error("Invalid Responses text delta");
        text.push(event.delta);
        observer.onText?.(event.delta);
        break;
      case "response.reasoning_summary_text.delta":
      case "response.reasoning_text.delta":
        if (typeof event.delta !== "string") throw new Error("Invalid Responses reasoning delta");
        if (event.delta) {
          reportedReasoning = true;
          observer.onReasoning?.(event.delta);
        }
        break;
      case "response.completed": {
        const { response } = event;
        if (!record(response) || response.status !== "completed" || !Array.isArray(response.output)) {
          throw new Error("Invalid completed Responses envelope");
        }
        if (!reportedReasoning && observer.onReasoning) {
          const summary = reasoningSummary(response.output);
          if (summary) observer.onReasoning(summary);
        }
        completed = response;
        return false;
      }
      case "response.incomplete":
        throw incompleteResponsesError(event.response, text.join(""));
      case "response.failed":
      case "error":
        throw new Error("Responses generation failed");
    }
  });
  if (!completed) throw new PartialModelError("Responses stream ended without a completed response", text.join(""));
  return completed;
}
