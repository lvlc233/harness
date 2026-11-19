import { anthropicMessagesCodec } from "./anthropic-messages";
import { createModelSender } from "./http";
import { openAIChatCompletionsCodec } from "./openai-chat-completions";
import { createOpenAIResponsesCodec } from "./openai-responses";

type ModelOptions = {
  model: string;
  apiKey: string;
  /** 完整请求端点。调用方可以选择与相同协议兼容的服务。 */
  endpoint?: string;
};

function validateModelOptions(model: string, apiKey: string) {
  if (!model.trim() || !apiKey.trim()) throw new TypeError("Model and API key are required");
}

function validateTokenLimit(limit: number) {
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new RangeError("Output token limit must be a positive integer");
  }
}

/** 配置 OpenAI Responses 协议的模型目标。 */
export function createOpenAIModel({
  model, apiKey, endpoint = "https://api.openai.com/v1/responses", maxOutputTokens, customTools,
}: ModelOptions & { maxOutputTokens?: number; customTools?: boolean }) {
  validateModelOptions(model, apiKey);
  if (maxOutputTokens !== undefined) validateTokenLimit(maxOutputTokens);
  return {
    codec: createOpenAIResponsesCodec({ customTools }),
    send: createModelSender("OpenAI Responses", endpoint, { authorization: `Bearer ${apiKey}` }, {
      model,
      // 循环重传历史。无服务端存储的推理续接需要响应包含加密推理内容。
      store: false,
      include: ["reasoning.encrypted_content"],
      ...(maxOutputTokens !== undefined ? { max_output_tokens: maxOutputTokens } : {}),
    }),
  };
}

/** 配置独立于 Responses 的 Chat Completions 模型目标。 */
export function createOpenAIChatModel({
  model, apiKey, endpoint = "https://api.openai.com/v1/chat/completions", maxCompletionTokens,
}: ModelOptions & { maxCompletionTokens?: number }) {
  validateModelOptions(model, apiKey);
  if (maxCompletionTokens !== undefined) validateTokenLimit(maxCompletionTokens);
  return {
    codec: openAIChatCompletionsCodec,
    send: createModelSender("OpenAI Chat Completions", endpoint, { authorization: `Bearer ${apiKey}` }, {
      model,
      ...(maxCompletionTokens !== undefined ? { max_completion_tokens: maxCompletionTokens } : {}),
    }),
  };
}

/** 配置 Anthropic Messages 协议的模型目标。 */
export function createAnthropicModel({
  model, apiKey, endpoint = "https://api.anthropic.com/v1/messages",
  maxTokens, apiVersion = "2023-06-01", workspaceId,
}: ModelOptions & { maxTokens: number; apiVersion?: string; workspaceId?: string }) {
  validateModelOptions(model, apiKey);
  validateTokenLimit(maxTokens);
  return {
    codec: anthropicMessagesCodec,
    send: createModelSender("Anthropic Messages", endpoint, {
      "x-api-key": apiKey,
      "anthropic-version": apiVersion,
      ...(workspaceId === undefined ? {} : { "anthropic-workspace-id": workspaceId }),
    }, { model, max_tokens: maxTokens }),
  };
}
