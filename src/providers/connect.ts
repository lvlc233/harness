/**
 * 把协议、端点和传输接成一个对话模型。
 *
 * 报文怎么建、响应怎么解释、用量怎么算，都是协议的事；这里只负责发出去和观测。
 */
import { PartialModelError, type ModelStreamObserver, type ModelUsage } from "../../../providers/model-usage";
import { createTransport, type TransportOptions } from "../../../providers/transport";
import type { ConversationCodec } from "../codec";
import type { ConversationModel } from "../projection";

export type ModelRequestOptions = Readonly<{
  stream: boolean;
  maxOutputTokens?: number;
  reasoningEffort?: string;
  outputSchema?: { name: string; schema: Record<string, unknown> };
}>;

export type ModelGeneration = Readonly<{
  protocol: string;
  origin: string;
  requestedModel: string;
  reportedModel?: string;
}>;

/** 一种对话形态 × 一种协议：报文、流式读取、用量解析。 */
export type ConversationProtocol = Readonly<{
  id: string;
  codec: ConversationCodec;
  requestOptions(options: ModelRequestOptions): Record<string, unknown>;
  readStream?(body: ReadableStream<Uint8Array>, observer: ModelStreamObserver): Promise<unknown>;
  readUsage?(payload: unknown): ModelUsage | undefined;
}>;

export type ConversationConnectionOptions = Omit<ModelRequestOptions, "stream"> &
  Omit<TransportOptions, "endpoint" | "headers"> &
  Readonly<{
    endpoint: string;
    model: string;
    headers?: Record<string, string>;
    stream?: boolean | ModelStreamObserver;
    observeUsage?: (usage: ModelUsage) => void;
    observeGeneration?: (source: ModelGeneration) => void;
  }>;

export function connectConversation(
  protocol: ConversationProtocol,
  {
    endpoint, model, headers = {}, stream, maxOutputTokens, reasoningEffort, outputSchema,
    observeUsage, observeGeneration, ...http
  }: ConversationConnectionOptions,
): ConversationModel {
  if (!model.trim()) throw new TypeError("Model is required");
  if (maxOutputTokens !== undefined && (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 1)) {
    throw new RangeError("Output token limit must be a positive integer");
  }
  if (stream && !protocol.readStream) {
    throw new TypeError(`Model protocol "${protocol.id}" does not support streaming`);
  }

  const transport = createTransport({ endpoint, headers, ...http });
  const origin = new URL(endpoint).origin;
  const requestOptions = protocol.requestOptions({
    stream: Boolean(stream), maxOutputTokens, reasoningEffort, outputSchema,
  });

  const send = async (request: Record<string, unknown>, signal: AbortSignal): Promise<unknown> => {
    let payload: unknown;
    try {
      payload = await transport(
        { ...request, ...requestOptions, model, stream: Boolean(stream) },
        signal,
        async response => {
          if (response.headers.get("content-type")?.includes("text/event-stream")) {
            if (!stream || !response.body || !protocol.readStream) throw new Error("Unexpected model event stream");
            return protocol.readStream(response.body, stream === true ? {} : stream);
          }
          try {
            return await response.json();
          } catch (error) {
            if (error instanceof SyntaxError) throw new Error(`${protocol.id} returned invalid JSON`);
            throw error;
          }
        },
      );
    } catch (error) {
      if (error instanceof PartialModelError && error.usage) observeUsage?.(error.usage);
      throw error;
    }
    const usage = protocol.readUsage?.(payload);
    if (usage) observeUsage?.(usage);
    if (observeGeneration) {
      const reportedModel = payload && typeof payload === "object" && "model" in payload ? payload.model : undefined;
      observeGeneration({
        protocol: protocol.id,
        origin,
        requestedModel: model,
        ...(typeof reportedModel === "string" && reportedModel ? { reportedModel } : {}),
      });
    }
    return payload;
  };

  return { codec: protocol.codec, send };
}
