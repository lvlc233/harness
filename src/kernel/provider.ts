import { readModelEvents } from "./model-sse";
import { projectMessage } from "../contract/message-projection";
import type { KernelMessage, KernelTool, ModelRetry, ModelTextSink, ToolCall } from "./loop";
import { PartialModelError } from "./loop";
import { createHash, randomUUID } from "node:crypto";
import { PublicRuntimeError } from "../contract/runtime";
import { setTimeout as delay } from "node:timers/promises";
import { isTokenCount } from "../contract/usage";
import { providerLimits } from "./provider-limits";
import type { ProviderLimits } from "../contract/provider-limits";
import { validateToolCallIdentities } from "./provider-tool-calls";

import { isReasoningEffort, type ReasoningEffort } from "../contract/harness";

export type ProviderConfig = {
  baseUrl: string;
  model: string;
  apiKey?: string;
  maxTokens: number;
  timeoutMs: number;
  sessionId?: string;
  maxRetries?: number;
  reasoningEffort?: ReasoningEffort;
  beforeRequest?: (signal: AbortSignal) => Promise<void>;
  observeLimits?: (limits: ProviderLimits) => void;
};
function reportedUsage(value: any): KernelMessage["usage"] {
  if (!value) return undefined;
  const counts = [value.prompt_tokens, value.completion_tokens, value.total_tokens];
  if (!counts.every(count => Number.isSafeInteger(count) && count >= 0)) return undefined;
  const cached = value.prompt_tokens_details?.cached_tokens;
  const reasoning = value.completion_tokens_details?.reasoning_tokens;
  return { inputTokens: counts[0], outputTokens: counts[1], totalTokens: counts[2],
    ...(isTokenCount(cached) && cached <= counts[0] ? { cacheReadTokens: cached } : {}),
    ...(isTokenCount(reasoning) && reasoning <= counts[1] ? { reasoningTokens: reasoning } : {}) };
}
/** Providers expose DeepSeek-style `reasoning_content` or a `reasoning` string; never merged into content. */
function reasoningText(value: any): string {
  if (typeof value?.reasoning_content === "string" && value.reasoning_content) return value.reasoning_content;
  if (typeof value?.reasoning === "string" && value.reasoning) return value.reasoning;
  return "";
}
export function requestOutputTokens(configured: number, remaining: number | undefined, minimum = 1) {
  if (remaining === undefined) return configured;
  const ceiling = Math.min(configured, remaining);
  if (ceiling < minimum)
    throw new PublicRuntimeError(`Run token budget cannot allow the protocol minimum of ${minimum} output tokens`);
  return ceiling;
}

export function modelEndpoint(config: ProviderConfig, endpoint: string) {
  const retries = config.maxRetries ?? 2;
  if (!Number.isSafeInteger(retries) || retries < 0 || retries > 5)
    throw new Error("Invalid provider retry budget");
  if (config.reasoningEffort !== undefined && !isReasoningEffort(config.reasoningEffort))
    throw new Error("Invalid reasoning effort");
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
  url.pathname = url.pathname.replace(/\/$/, "") + endpoint;
  return url;
}

async function modelErrorKind(response: Response) {
  if (response.status === 402) return "quota";
  if (![400, 403, 429].includes(response.status) ||
      !response.headers.get("content-type")?.includes("application/json")) return;
  const reader = response.body?.getReader();
  if (!reader) return;
  try {
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 16 * 1024) return;
      chunks.push(value);
    }
    const error = JSON.parse(Buffer.concat(chunks).toString("utf8"))?.error;
    const codes = [error?.code, error?.type];
    if (codes.some(code => code === "insufficient_quota" || code === "billing_hard_limit_reached")) return "quota";
    if (codes.includes("model_not_found")) return "model";
  } catch {
    // Keep the status-based diagnosis when a provider sends an unreadable body.
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function modelErrorHint(status: number, kind: Awaited<ReturnType<typeof modelErrorKind>>) {
  if (kind === "quota") return "account quota or billing limit exhausted; check billing or switch to a funded model endpoint";
  if (kind === "model" || status === 404) return "model or API route unavailable; check the configured model ID and endpoint, or select an available model";
  if (status === 401) return "authentication failed; update the configured credential or sign in again";
  if (status === 403) return "access denied; check account permissions for this model or select a model your account can access";
  if (status === 429) return "request rate limit reached; wait before trying again or reduce request concurrency";
  if (status >= 500) return "provider unavailable; retry later or switch endpoints";
  return "request rejected; check the model and its supported parameters";
}

/** HTTP failure exhausted before a successful response body was opened. */
export class TransientModelHttpError extends PublicRuntimeError {
  constructor(readonly status: number) {
    super(`Model service HTTP ${status}: ${modelErrorHint(status, undefined)}`);
  }
}

/** Fetch failed before receiving response headers and exhausted primary retries. */
export class ModelConnectionError extends PublicRuntimeError {
  constructor() {
    super("Model connection failed or timed out; check service address and network");
  }
}

export async function sendModelRequest(
  url: URL, request: RequestInit, config: ProviderConfig, signal: AbortSignal,
  onRetry?: (retry: ModelRetry) => void,
) {
  const retries = config.maxRetries ?? 2;
  const backoff = async (attempt: number, reason: ModelRetry["reason"], retryAfter?: string | null) => {
    const hint = retryAfter?.trim();
    const seconds = hint ? Number(hint) : NaN;
    const serverDelay = !hint ? NaN : Number.isFinite(seconds) ? seconds * 1000 : Date.parse(hint) - Date.now();
    const jitteredDelay = Math.min(500 * 2 ** attempt, 10000) * (0.5 + Math.random());
    const waitMs = Math.round(Math.max(0, Math.min(Number.isFinite(serverDelay) ? serverDelay : jitteredDelay, 30000)));
    signal.throwIfAborted();
    onRetry?.({ attempt: attempt + 2, waitMs, reason });
    await delay(waitMs, undefined, { signal });
  };
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    await config.beforeRequest?.(signal);
    signal.throwIfAborted();
    let response: Response;
    try {
      response = await fetch(url, {
        ...request,
        redirect: "manual",
        signal: AbortSignal.any([
          signal,
          AbortSignal.timeout(config.timeoutMs),
        ]),
      });
    } catch {
      signal.throwIfAborted();
      if (attempt >= retries) throw new ModelConnectionError();
      await backoff(attempt, "connection");
      continue;
    }
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel().catch(() => {});
      signal.throwIfAborted();
      throw new PublicRuntimeError(`Model service HTTP ${response.status}: redirects are not supported; check the configured endpoint`);
    }
    if (config.observeLimits) {
      const limits = providerLimits(response.headers);
      if (limits) config.observeLimits(limits);
    }
    if (response.ok) return response;
    const kind = await modelErrorKind(response);
    signal.throwIfAborted();
    await response.body?.cancel().catch(() => {});
    if (attempt >= retries && !kind && [429, 500, 502, 503, 504].includes(response.status))
      throw new TransientModelHttpError(response.status);
    if (kind || (response.status !== 429 && response.status < 500) || attempt >= retries)
      throw new PublicRuntimeError(`Model service HTTP ${response.status}: ${modelErrorHint(response.status, kind)}`);
    const retryAfter = response.headers.get("retry-after");
    await backoff(attempt, response.status, retryAfter);
  }
}

export function openCodeSessionHeader(url: URL, sessionId?: string): Record<string, string> {
  if (url.hostname !== "opencode.ai") return {};
  const hash = createHash("sha256").update(sessionId ?? randomUUID()).digest("hex");
  return { "x-opencode-session": "nonlinear-" + hash };
}

export function providerIdentity(baseUrl: string) {
  return createHash("sha256").update(baseUrl).digest("hex");
}

export function compatibleProvider(config: ProviderConfig) {
  const url = modelEndpoint(config, "/chat/completions");
  const routing = openCodeSessionHeader(url, config.sessionId);
  return async (
    messages: KernelMessage[],
    tools: KernelTool[],
    signal: AbortSignal,
    onText?: ModelTextSink,
    onRetry?: (retry: ModelRetry) => void,
    outputSchema?: Record<string, unknown>,
    remainingTokens?: number,
  ): Promise<KernelMessage> => {
    const request: RequestInit = {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "nonlinear-harness/1.0",
        ...routing,
        ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: config.model,
        messages: messages.map(projectMessage).map(
          ({ role, content, tool_calls, tool_call_id }) => ({
            role,
            content,
            ...(tool_calls ? { tool_calls } : {}),
            ...(tool_call_id ? { tool_call_id } : {}),
          }),
        ),
        max_tokens: requestOutputTokens(config.maxTokens, remainingTokens),
        stream: true,
        stream_options: { include_usage: true },
        ...(config.reasoningEffort ? { reasoning_effort: config.reasoningEffort } : {}),
        ...(outputSchema ? { response_format: { type: "json_schema", json_schema: {
          name: "harness_output", strict: true, schema: outputSchema,
        } } } : {}),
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
    const response = await sendModelRequest(url, request, config, signal, onRetry);
    if (!response.body) throw new Error("Empty model response");
    if (response.headers.get("content-type")?.includes("text/event-stream"))
      return readStream(response.body, onText, { provider: providerIdentity(config.baseUrl), protocol: "chat-completions", model: config.model });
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
    if (choice?.finish_reason === "length")
      throw new PartialModelError("Model reached its output token limit; increase the configured limit or shorten the request",
        typeof message?.content === "string" ? message.content : "", reportedUsage(payload.usage));
    if (choice?.finish_reason === "content_filter")
      throw new PublicRuntimeError("Model response was blocked by the provider content filter");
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
            typeof call?.id !== "string" ||
            call.type !== "function" ||
            typeof call.function?.name !== "string" ||
            typeof call.function?.arguments !== "string",
        ))
    )
      throw new Error("Invalid model tool calls");
    validateToolCallFinish(choice.finish_reason, message.tool_calls ?? []);
    if (message.refusal != null && typeof message.refusal !== "string")
      throw new PublicRuntimeError("Invalid model refusal");
    if (message.refusal?.length && message.tool_calls?.length)
      throw new PublicRuntimeError("Model refusal cannot include tool calls");
    const reasoning = reasoningText(message);
    if (reasoning) onText?.reasoning?.(reasoning);
    return {
      role: "assistant",
      generation: { provider: providerIdentity(config.baseUrl), protocol: "chat-completions", model: typeof payload.model === "string" && payload.model ? payload.model : config.model },
      stopReason: choice.finish_reason,
      content: (message.content ?? "") + (message.refusal ?? ""),
      ...(reportedUsage(payload.usage) ? { usage: reportedUsage(payload.usage) } : {}),
      ...(message.tool_calls?.length ? { tool_calls: message.tool_calls } : {}),
    };
  };
}

function validateToolCallFinish(finish: string, calls: ToolCall[]) {
  if ((finish === "tool_calls") !== (calls.length > 0)) {
    throw new PublicRuntimeError("Model finish reason does not match the tool calls");
  }
  validateToolCallIdentities(calls);
}

async function readStream(
  body: ReadableStream<Uint8Array>,
  onText?: ModelTextSink,
  generation?: KernelMessage["generation"],
): Promise<KernelMessage> {
  const calls = new Map<number, ToolCall>();
  let usage: KernelMessage["usage"];
  let content = "";
  let refused = false;
  let finish: string | undefined;
  await readModelEvents(body, data => {
    if (data === "[DONE]") return false;
    const payload = JSON.parse(data);
    if (generation && typeof payload.model === "string" && payload.model) generation.model = payload.model;
    if (payload.error) throw new Error("Model stream returned an error");
    usage = reportedUsage(payload.usage) ?? usage;
    const choice = payload.choices?.[0];
    if (!choice) return;
    if (choice.finish_reason) finish = choice.finish_reason;
    const delta = choice.delta;
    const reasoning = reasoningText(delta);
    if (reasoning) onText?.reasoning?.(reasoning);
    if (typeof delta?.content === "string") {
      content += delta.content;
      onText?.(delta.content);
    }
    if (delta?.refusal != null) {
      if (typeof delta.refusal !== "string") throw new PublicRuntimeError("Invalid model refusal");
      if (delta.refusal.length) refused = true;
      content += delta.refusal;
      onText?.(delta.refusal);
    }
    if (delta?.tool_calls != null) {
      if (!Array.isArray(delta.tool_calls))
        throw new Error("Invalid streamed tool calls");
      for (const part of delta.tool_calls) {
        if (
          !Number.isSafeInteger(part?.index) ||
          part.index < 0 ||
          part.index >= 64
        )
          throw new Error("Invalid streamed tool index");
        if ((part.id != null && typeof part.id !== "string") ||
          (part.function?.name != null && typeof part.function.name !== "string") ||
          (part.function?.arguments != null && typeof part.function.arguments !== "string"))
          throw new Error("Invalid streamed tool calls");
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
  });
  if (finish === "length")
    throw new PartialModelError("Model reached its output token limit; increase the configured limit or shorten the request", content, usage);
  if (finish === "content_filter")
    throw new PublicRuntimeError("Model response was blocked by the provider content filter");
  if (finish !== "stop" && finish !== "tool_calls")
    throw new PublicRuntimeError("Model stream ended before a complete response");
  const tool_calls = [...calls.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, call]) => call);
  validateToolCallFinish(finish, tool_calls);
  if (refused && tool_calls.length) throw new PublicRuntimeError("Model refusal cannot include tool calls");
  return {
    role: "assistant",
    stopReason: finish,
    ...(generation ? { generation } : {}),
    content,
    ...(usage ? { usage } : {}),
    ...(tool_calls.length ? { tool_calls } : {}),
  };
}
