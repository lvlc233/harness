import { connectConversation, type ConversationConnectionOptions } from "./connect";
import { createOpenAIResponsesCodec } from "./openai-responses";
import { anthropicMessagesProtocol, chatCompletionsProtocol, responsesProtocol } from "./protocols";

export type { ModelGeneration } from "./connect";

type ModelOptions = Omit<ConversationConnectionOptions, "endpoint" | "headers"> & {
  apiKey: string;
  endpoint?: string;
};

function requireApiKey(apiKey: string) {
  if (!apiKey.trim()) throw new TypeError("API key is required");
}

/** 内置 OpenAI Responses 端点及鉴权。 */
export function createOpenAIModel({
  apiKey, endpoint = "https://api.openai.com/v1/responses", customTools, ...options
}: ModelOptions & { customTools?: boolean }) {
  requireApiKey(apiKey);
  const protocol = customTools === undefined ? responsesProtocol : {
    ...responsesProtocol, codec: createOpenAIResponsesCodec({ customTools }),
  };
  return connectConversation(protocol, { ...options, endpoint, headers: { authorization: `Bearer ${apiKey}` } });
}

/** 内置 Chat Completions 端点及鉴权。 */
export function createOpenAIChatModel({
  apiKey, endpoint = "https://api.openai.com/v1/chat/completions", maxCompletionTokens, ...options
}: Omit<ModelOptions, "maxOutputTokens"> & { maxCompletionTokens?: number }) {
  requireApiKey(apiKey);
  return connectConversation(chatCompletionsProtocol, {
    ...options, endpoint, maxOutputTokens: maxCompletionTokens,
    headers: { authorization: `Bearer ${apiKey}` },
  });
}

/** 内置 Anthropic Messages 端点及鉴权。 */
export function createAnthropicModel({
  apiKey, endpoint = "https://api.anthropic.com/v1/messages",
  maxTokens, apiVersion = "2023-06-01", workspaceId, ...options
}: Omit<ModelOptions, "maxOutputTokens" | "reasoningEffort" | "outputSchema"> & {
  maxTokens: number; apiVersion?: string; workspaceId?: string;
}) {
  requireApiKey(apiKey);
  return connectConversation(anthropicMessagesProtocol, {
    ...options, endpoint, maxOutputTokens: maxTokens,
    headers: {
      "x-api-key": apiKey,
      "anthropic-version": apiVersion,
      ...(workspaceId === undefined ? {} : { "anthropic-workspace-id": workspaceId }),
    },
  });
}
