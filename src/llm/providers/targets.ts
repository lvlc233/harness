import { anthropicMessagesProtocol } from "./anthropic-messages";
import { connectModel, type ModelConnectOptions } from "./connect";
import { openAIChatCompletionsProtocol } from "./openai-chat-completions";
import { createOpenAIResponsesProtocol, openAIResponsesProtocol } from "./openai-responses";

export type { ModelGeneration } from "./connect";

type TargetOptions = Omit<ModelConnectOptions, "endpoint" | "headers"> & {
  apiKey: string;
  endpoint?: string;
};

function requireApiKey(apiKey: string) {
  if (!apiKey.trim()) throw new TypeError("API key is required");
}

/** 内置 OpenAI Responses 端点及鉴权。 */
export function createOpenAIModel({
  apiKey, endpoint = "https://api.openai.com/v1/responses", customTools, ...options
}: TargetOptions & { customTools?: boolean }) {
  requireApiKey(apiKey);
  const protocol = customTools === undefined ? openAIResponsesProtocol : createOpenAIResponsesProtocol({ customTools });
  return connectModel(protocol, { ...options, endpoint, headers: { authorization: `Bearer ${apiKey}` } });
}

/** 内置 Chat Completions 端点及鉴权。 */
export function createOpenAIChatModel({
  apiKey, endpoint = "https://api.openai.com/v1/chat/completions", ...options
}: TargetOptions) {
  requireApiKey(apiKey);
  return connectModel(openAIChatCompletionsProtocol, {
    ...options, endpoint, headers: { authorization: `Bearer ${apiKey}` },
  });
}

/** 内置 Anthropic Messages 端点及鉴权。 */
export function createAnthropicModel({
  apiKey, endpoint = "https://api.anthropic.com/v1/messages",
  apiVersion = "2023-06-01", workspaceId, ...options
}: TargetOptions & { apiVersion?: string; workspaceId?: string }) {
  requireApiKey(apiKey);
  return connectModel(anthropicMessagesProtocol, {
    ...options, endpoint,
    headers: {
      "x-api-key": apiKey,
      "anthropic-version": apiVersion,
      ...(workspaceId === undefined ? {} : { "anthropic-workspace-id": workspaceId }),
    },
  });
}
