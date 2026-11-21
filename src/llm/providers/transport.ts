/**
 * 模型传输：地址、鉴权、超时、重试、取消。
 *
 * 它不认识消息、工具或协议；请求体由调用方建好，响应由调用方自己读。
 */
import type { ProviderLimits } from "./limits";
import { createHttpSender, type ModelRetry } from "./http";

export type TransportOptions = Readonly<{
  endpoint: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxRetries?: number;
  beforeRequest?(signal: AbortSignal): Promise<void>;
  onRetry?(retry: ModelRetry): void;
  observeLimits?(limits: ProviderLimits): void;
}>;

/** 发请求；拿到响应后交给 read 决定读 JSON 还是读事件流。 */
export type Transport = (
  request: Record<string, unknown>,
  signal: AbortSignal,
  read: (response: Response) => Promise<unknown>,
) => Promise<unknown>;

export function createTransport({ endpoint, headers, ...http }: TransportOptions): Transport {
  return createHttpSender({ provider: "model", endpoint, headers, ...http });
}
