import type { KernelMessage, KernelTool, ToolCall } from "./runtime";
import { createHash, randomUUID } from "node:crypto";
import { PublicRuntimeError } from "../runtime-contract";
import { setTimeout as delay } from "node:timers/promises";

export type ProviderConfig = {
  baseUrl: string;
  model: string;
  apiKey?: string;
  maxTokens: number;
  timeoutMs: number;
  sessionId?: string;
  maxRetries?: number;
};
export function compatibleProvider(config: ProviderConfig) {
  const retries = config.maxRetries ?? 2;
  if (!Number.isSafeInteger(retries) || retries < 0 || retries > 5)
    throw new Error("Invalid provider retry budget");
  const url = new URL(config.baseUrl);
  if (
    !["https:", "http:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error("Invalid model service URL");
  if (
    url.protocol === "http:" &&
    !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
  )
    throw new Error("Remote model services require HTTPS");
  url.pathname = url.pathname.replace(/\/$/, "") + "/chat/completions";
  const session =
    "nonlinear-" +
    createHash("sha256")
      .update(config.sessionId ?? randomUUID())
      .digest("hex");
  return async (
    messages: KernelMessage[],
    tools: KernelTool[],
    signal: AbortSignal,
    onText?: (text: string) => void,
  ): Promise<KernelMessage> => {
    const request: RequestInit = {
      method: "POST",
      redirect: "error",
      headers: {
        "content-type": "application/json",
        "user-agent": "nonlinear-harness/1.0",
        ...(url.hostname === "opencode.ai"
          ? { "x-opencode-session": session }
          : {}),
        ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: config.model,
        messages: messages.map(
          ({ role, content, tool_calls, tool_call_id }) => ({
            role,
            content,
            ...(tool_calls ? { tool_calls } : {}),
            ...(tool_call_id ? { tool_call_id } : {}),
          }),
        ),
        max_tokens: config.maxTokens,
        stream: true,
        ...(tools.length
          ? {
              tools: tools.map((tool) => ({
                type: "function",
                function: {
                  name: tool.name,
                  description: tool.description,
                  parameters: tool.parameters,
                },
              })),
            }
          : {}),
      }),
    };
    let response!: Response;
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      try {
        response = await fetch(url, {
          ...request,
          signal: AbortSignal.any([
            signal,
            AbortSignal.timeout(config.timeoutMs),
          ]),
        });
      } catch {
        signal.throwIfAborted();
        if (attempt >= retries)
          throw new PublicRuntimeError(
            "Model connection failed or timed out; check service address and network",
          );
        await delay(Math.min(500 * 2 ** attempt, 10000), undefined, { signal });
        continue;
      }
      if (![429, 502, 503, 504].includes(response.status) || attempt >= retries)
        break;
      const retryAfter = response.headers.get("retry-after");
      const seconds = retryAfter === null ? NaN : Number(retryAfter);
      const wait = Number.isFinite(seconds)
        ? seconds * 1000
        : retryAfter
          ? Date.parse(retryAfter) - Date.now()
          : 500 * 2 ** attempt;
      await response.body?.cancel();
      await delay(
        Math.max(0, Math.min(Number.isFinite(wait) ? wait : 1000, 30000)),
        undefined,
        { signal },
      );
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new PublicRuntimeError(
        `Model service HTTP ${response.status}; check model, authorization and quota`,
      );
    }
    if (!response.body) throw new Error("Empty model response");
    if (response.headers.get("content-type")?.includes("text/event-stream"))
      return readStream(response.body, onText);
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > 8 * 1024 * 1024)
          throw new Error("Model response exceeds 8 MiB");
        chunks.push(value);
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const choice = payload.choices?.[0],
      message = choice?.message;
    if (
      !message ||
      message.role !== "assistant" ||
      !["stop", "tool_calls"].includes(choice.finish_reason)
    )
      throw new Error("Model response incomplete or incompatible");
    if (
      message.tool_calls !== undefined &&
      (!Array.isArray(message.tool_calls) ||
        message.tool_calls.some(
          (call: any) =>
            typeof call.id !== "string" ||
            call.type !== "function" ||
            typeof call.function?.name !== "string" ||
            typeof call.function?.arguments !== "string",
        ))
    )
      throw new Error("Invalid model tool calls");
    return {
      role: "assistant",
      content: message.content ?? "",
      ...(message.tool_calls?.length ? { tool_calls: message.tool_calls } : {}),
    };
  };
}

async function readStream(
  body: ReadableStream<Uint8Array>,
  onText?: (text: string) => void,
): Promise<KernelMessage> {
  const reader = body.getReader(),
    decoder = new TextDecoder();
  const calls = new Map<number, ToolCall>();
  let buffer = "",
    content = "",
    finish: string | undefined,
    size = 0;
  const frame = (block: string) => {
    const data = block
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n");
    if (!data || data === "[DONE]") return;
    const payload = JSON.parse(data);
    if (payload.error) throw new Error("Model stream returned an error");
    const choice = payload.choices?.[0];
    if (!choice) return;
    if (choice.finish_reason) finish = choice.finish_reason;
    const delta = choice.delta;
    if (typeof delta?.content === "string") {
      content += delta.content;
      onText?.(delta.content);
    }
    if (delta?.tool_calls) {
      if (!Array.isArray(delta.tool_calls))
        throw new Error("Invalid streamed tool calls");
      for (const part of delta.tool_calls) {
        if (
          !Number.isSafeInteger(part.index) ||
          part.index < 0 ||
          part.index >= 64
        )
          throw new Error("Invalid streamed tool index");
        const call = calls.get(part.index) ?? {
          id: "",
          type: "function" as const,
          function: { name: "", arguments: "" },
        };
        if (part.id) call.id += part.id;
        if (part.function?.name) call.function.name += part.function.name;
        if (part.function?.arguments)
          call.function.arguments += part.function.arguments;
        calls.set(part.index, call);
      }
    }
  };
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 8 * 1024 * 1024) throw new Error("Model stream exceeds 8 MiB");
      buffer += decoder.decode(value, { stream: true });
      // Normalize complete line endings, retaining a trailing CR across chunks.
      buffer = buffer.replace(/\r\n/g, "\n");
      let end: number;
      while ((end = buffer.indexOf("\n\n")) >= 0) {
        frame(buffer.slice(0, end));
        buffer = buffer.slice(end + 2);
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) frame(buffer);
    if (!["stop", "tool_calls"].includes(finish ?? ""))
      throw new Error("Model stream incomplete or token budget exhausted");
    const tool_calls = [...calls.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, call]) => call);
    if (tool_calls.some((call) => !call.id || !call.function.name))
      throw new Error("Incomplete streamed tool call");
    return {
      role: "assistant",
      content,
      ...(tool_calls.length ? { tool_calls } : {}),
    };
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
