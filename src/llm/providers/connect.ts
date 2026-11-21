/**
 * 把协议、端点和传输接成一个模型。
 *
 * 报文怎么建、回复怎么解、用量怎么算，都是协议的事；这里只负责发出去和看结果。
 */
import type { Model, ModelProtocol, ModelReply, ModelRequest } from "./contract";
import { PartialModelError, type ModelStreamObserver, type ModelUsage } from "./model-usage";
import { createTransport, type TransportOptions } from "./transport";

export type ModelGeneration = Readonly<{
  protocol: string;
  origin: string;
  requestedModel: string;
  reportedModel?: string;
}>;

export type ModelConnectOptions = Omit<TransportOptions, "endpoint" | "headers"> &
  Readonly<{
    endpoint: string;
    model: string;
    headers?: Record<string, string>;
    /** 这个目标要不要用流式；真正流不流还看这一次有没有人要看。 */
    stream?: boolean;
    observeUsage?: (usage: ModelUsage) => void;
    observeGeneration?: (source: ModelGeneration) => void;
  }>;

export function connectModel(protocol: ModelProtocol, options: ModelConnectOptions): Model {
  const { endpoint, model, headers = {}, stream, observeUsage, observeGeneration, ...http } = options;
  if (!model.trim()) throw new TypeError("Model is required");
  if (stream && !protocol.readStream)
    throw new TypeError(`Model protocol "${protocol.id}" does not support streaming`);

  const transport = createTransport({ endpoint, headers, ...http });
  const origin = new URL(endpoint).origin;

  return {
    id: protocol.id,

    async ask(
      request: ModelRequest,
      signal: AbortSignal,
      observer?: ModelStreamObserver,
    ): Promise<ModelReply> {
      const streaming = Boolean(stream && observer && protocol.readStream);
      let payload: unknown;
      try {
        payload = await transport(
          { ...protocol.encode(request, streaming), model, stream: streaming },
          signal,
          async response => {
            if (response.headers.get("content-type")?.includes("text/event-stream")) {
              if (!streaming || !response.body || !protocol.readStream)
                throw new Error("Unexpected model event stream");
              return protocol.readStream(response.body, observer!);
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
        const reportedModel = payload && typeof payload === "object" && "model" in payload
          ? (payload as { model?: unknown }).model
          : undefined;
        observeGeneration({
          protocol: protocol.id,
          origin,
          requestedModel: model,
          ...(typeof reportedModel === "string" && reportedModel ? { reportedModel } : {}),
        });
      }

      const reply = protocol.decode(payload);
      return usage ? { ...reply, usage } : reply;
    },
  };
}
