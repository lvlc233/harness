import { anthropicMessagesCodec } from "./anthropic-messages";
import { readChatStream } from "./chat-stream";
import { createModelSender, type ModelHttpOptions } from "./http";
import { readMessagesStream } from "./messages-stream";
import {
  PartialModelError, readChatUsage, readMessagesUsage, readResponsesUsage,
  type ModelStreamObserver, type ModelUsage,
} from "./model-usage";
import { openAIChatCompletionsCodec } from "./openai-chat-completions";
import { createOpenAIResponsesCodec } from "./openai-responses";
import { readResponsesStream } from "./responses-stream";

type ModelOptions = {
  model: string;
  apiKey: string;
  /** 完整请求端点。调用方可以选择与相同协议兼容的服务。 */
  endpoint?: string;
  /** 开启 SSE，可选地接收文本及推理增量。 */
  stream?: boolean | ModelStreamObserver;
  observeUsage?: (usage: ModelUsage) => void;
  observeGeneration?: (source: ModelGeneration) => void;
} & Omit<ModelHttpOptions, "readResponse">;

export type ModelGeneration = Readonly<{
  protocol: "responses" | "chat-completions" | "anthropic-messages";
  origin: string;
  requestedModel: string;
  reportedModel?: string;
}>;

type OpenAIOptions = {
  reasoningEffort?: string;
  outputSchema?: { name: string; schema: Record<string, unknown> };
};

function responseOptions(
  { stream, observeUsage, observeGeneration, timeoutMs, maxRetries, observeLimits, beforeRequest, onRetry }: ModelOptions,
  source: ModelGeneration,
  readStream: (body: ReadableStream<Uint8Array>, observer: ModelStreamObserver) => Promise<unknown>,
  readUsage: (response: unknown) => ModelUsage | undefined,
): ModelHttpOptions {
  return {
    timeoutMs, maxRetries, observeLimits, beforeRequest, onRetry,
    async readResponse(response) {
      let payload: unknown;
      try {
        if (response.headers.get("content-type")?.includes("text/event-stream")) {
          if (!stream || !response.body) throw new Error("Unexpected model event stream");
          payload = await readStream(response.body, stream === true ? {} : stream);
        } else {
          payload = await response.json();
        }
      } catch (error) {
        if (error instanceof PartialModelError && error.usage) observeUsage?.(error.usage);
        throw error;
      }
      const usage = readUsage(payload);
      if (usage) observeUsage?.(usage);
      if (observeGeneration) {
        const model = payload && typeof payload === "object" && "model" in payload ? payload.model : undefined;
        // 分别记录配置模型和供应商实际报告的模型，端点只公开 origin。
        observeGeneration({ ...source, ...(typeof model === "string" && model ? { reportedModel: model } : {}) });
      }
      return payload;
    },
  };
}

function validateModelOptions(model: string, apiKey: string) {
  if (!model.trim() || !apiKey.trim()) throw new TypeError("Model and API key are required");
}

function validateTokenLimit(limit: number) {
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new RangeError("Output token limit must be a positive integer");
  }
}

/** 配置 OpenAI Responses 协议的模型目标。 */
export function createOpenAIModel(options: ModelOptions & OpenAIOptions & {
  maxOutputTokens?: number; customTools?: boolean;
}) {
  const {
    model, apiKey, endpoint = "https://api.openai.com/v1/responses",
    maxOutputTokens, customTools, stream, reasoningEffort, outputSchema,
  } = options;
  validateModelOptions(model, apiKey);
  if (maxOutputTokens !== undefined) validateTokenLimit(maxOutputTokens);
  return {
    codec: createOpenAIResponsesCodec({ customTools }),
    send: createModelSender("OpenAI Responses", endpoint, { authorization: `Bearer ${apiKey}` }, {
      model,
      // 循环重传历史。无服务端存储的推理续接需要响应包含加密推理内容。
      store: false,
      include: ["reasoning.encrypted_content"],
      stream: Boolean(stream),
      ...(reasoningEffort !== undefined ? { reasoning: { effort: reasoningEffort } } : {}),
      ...(outputSchema ? { text: { format: { type: "json_schema", strict: true, ...outputSchema } } } : {}),
      ...(maxOutputTokens !== undefined ? { max_output_tokens: maxOutputTokens } : {}),
    }, responseOptions(options, { protocol: "responses", origin: new URL(endpoint).origin, requestedModel: model },
    readResponsesStream, readResponsesUsage)),
  };
}

/** 配置独立于 Responses 的 Chat Completions 模型目标。 */
export function createOpenAIChatModel(options: ModelOptions & OpenAIOptions & {
  maxCompletionTokens?: number;
}) {
  const {
    model, apiKey, endpoint = "https://api.openai.com/v1/chat/completions",
    maxCompletionTokens, stream, reasoningEffort, outputSchema,
  } = options;
  validateModelOptions(model, apiKey);
  if (maxCompletionTokens !== undefined) validateTokenLimit(maxCompletionTokens);
  return {
    codec: openAIChatCompletionsCodec,
    send: createModelSender("OpenAI Chat Completions", endpoint, { authorization: `Bearer ${apiKey}` }, {
      model,
      stream: Boolean(stream),
      ...(stream ? { stream_options: { include_usage: true } } : {}),
      ...(reasoningEffort !== undefined ? { reasoning_effort: reasoningEffort } : {}),
      ...(outputSchema ? { response_format: { type: "json_schema", json_schema: { strict: true, ...outputSchema } } } : {}),
      ...(maxCompletionTokens !== undefined ? { max_completion_tokens: maxCompletionTokens } : {}),
    }, responseOptions(options, { protocol: "chat-completions", origin: new URL(endpoint).origin, requestedModel: model },
    readChatStream, readChatUsage)),
  };
}

/** 配置 Anthropic Messages 协议的模型目标。 */
export function createAnthropicModel(options: ModelOptions & {
  maxTokens: number; apiVersion?: string; workspaceId?: string;
}) {
  const {
    model, apiKey, endpoint = "https://api.anthropic.com/v1/messages",
    maxTokens, apiVersion = "2023-06-01", workspaceId, stream,
  } = options;
  validateModelOptions(model, apiKey);
  validateTokenLimit(maxTokens);
  return {
    codec: anthropicMessagesCodec,
    send: createModelSender("Anthropic Messages", endpoint, {
      "x-api-key": apiKey,
      "anthropic-version": apiVersion,
      ...(workspaceId === undefined ? {} : { "anthropic-workspace-id": workspaceId }),
    }, { model, max_tokens: maxTokens, stream: Boolean(stream) },
    responseOptions(options, { protocol: "anthropic-messages", origin: new URL(endpoint).origin, requestedModel: model },
    readMessagesStream, readMessagesUsage)),
  };
}
