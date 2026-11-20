import { anthropicMessagesCodec } from "./anthropic-messages";
import { readChatStream } from "./chat-stream";
import type { ConversationProtocol } from "./connect";
import { readMessagesStream } from "./messages-stream";
import { openAIChatCompletionsCodec } from "./openai-chat-completions";
import { openAIResponsesCodec } from "./openai-responses";
import { readResponsesStream } from "./responses-stream";
import { readChatUsage, readMessagesUsage, readResponsesUsage } from "./usage";

/** 协议模块只负责报文和响应语义，由连接提供端点和鉴权。 */
export const responsesProtocol: ConversationProtocol = {
  id: "responses",
  codec: openAIResponsesCodec,
  readStream: readResponsesStream,
  readUsage: readResponsesUsage,
  requestOptions: ({ maxOutputTokens, reasoningEffort, outputSchema }) => ({
    // 本地重传历史时，模型需要在响应中返回可续接的推理项。
    store: false,
    include: ["reasoning.encrypted_content"],
    ...(maxOutputTokens !== undefined ? { max_output_tokens: maxOutputTokens } : {}),
    ...(reasoningEffort !== undefined ? { reasoning: { effort: reasoningEffort } } : {}),
    ...(outputSchema ? { text: { format: { type: "json_schema", strict: true, ...outputSchema } } } : {}),
  }),
};

export const chatCompletionsProtocol: ConversationProtocol = {
  id: "chat-completions",
  codec: openAIChatCompletionsCodec,
  readStream: readChatStream,
  readUsage: readChatUsage,
  requestOptions: ({ stream, maxOutputTokens, reasoningEffort, outputSchema }) => ({
    ...(stream ? { stream_options: { include_usage: true } } : {}),
    ...(maxOutputTokens !== undefined ? { max_completion_tokens: maxOutputTokens } : {}),
    ...(reasoningEffort !== undefined ? { reasoning_effort: reasoningEffort } : {}),
    ...(outputSchema ? { response_format: { type: "json_schema", json_schema: { strict: true, ...outputSchema } } } : {}),
  }),
};

export const anthropicMessagesProtocol: ConversationProtocol = {
  id: "anthropic-messages",
  codec: anthropicMessagesCodec,
  readStream: readMessagesStream,
  readUsage: readMessagesUsage,
  requestOptions({ maxOutputTokens, reasoningEffort, outputSchema }) {
    if (maxOutputTokens === undefined) throw new TypeError("Anthropic Messages requires an output token limit");
    if (reasoningEffort !== undefined || outputSchema !== undefined) {
      throw new TypeError("This Anthropic Messages adapter does not support these request options");
    }
    return { max_tokens: maxOutputTokens };
  },
};
