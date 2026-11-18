import type { KernelOptions } from "./runtime";
import { providerIdentity, modelEndpoint, openCodeSessionHeader, requestOutputTokens, sendModelRequest, type ProviderConfig } from "./provider";
import { readResponsesStream, responsesInput } from "./responses-codec";
import { PublicRuntimeError } from "../runtime-contract";

export const responsesMinimumOutputTokens = 16;

export function responsesProvider(config: ProviderConfig): KernelOptions["generate"] {
  const url = modelEndpoint(config, "/responses");
  const routing = openCodeSessionHeader(url, config.sessionId);
  return async (messages, tools, signal, onText, onRetry, outputSchema, remainingTokens) => {
    const response = await sendModelRequest(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...routing,
        ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: config.model,
        max_output_tokens: requestOutputTokens(config.maxTokens, remainingTokens, responsesMinimumOutputTokens),
        stream: true,
        store: false,
        include: ["reasoning.encrypted_content"],
        ...(config.reasoningEffort ? { reasoning: { effort: config.reasoningEffort } } : {}),
        ...(outputSchema ? { text: { format: {
          type: "json_schema", name: "harness_output", strict: true, schema: outputSchema,
        } } } : {}),
        ...responsesInput(messages, tools, { provider: providerIdentity(config.baseUrl), model: config.model }),
      }),
    }, config, signal, onRetry);
    if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream")) {
      await response.body?.cancel();
      throw new PublicRuntimeError("Responses endpoint did not return an SSE stream");
    }
    const message = await readResponsesStream(response.body, onText, onText?.reasoning, { provider: providerIdentity(config.baseUrl), protocol: "responses", model: config.model });
    if (message.responsesReplay) message.responsesReplay = { ...message.responsesReplay, provider: providerIdentity(config.baseUrl), model: config.model };
    return message;
  };
}
