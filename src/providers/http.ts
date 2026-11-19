import { setTimeout as delay } from "node:timers/promises";
import { providerLimits, type ProviderLimits } from "./limits";

/** 已安排的下一次 HTTP 尝试，首个重试的 attempt 为 2。 */
export type ModelRetry = Readonly<{ attempt: number; waitMs: number; reason: number | "connection" }>;

export type ModelHttpOptions = {
  /** 每次请求的超时，包括读取响应。 */
  timeoutMs?: number;
  maxRetries?: number;
  /** 每次发出请求前都重新准入，准入等待不占请求超时。 */
  beforeRequest?(signal: AbortSignal): Promise<void>;
  onRetry?(retry: ModelRetry): void;
  observeLimits?(limits: ProviderLimits): void;
  readResponse?(response: Response): Promise<unknown>;
};

const retryStatuses = new Set([408, 429, 500, 502, 503, 504]);
const maximumBackoffMs = 30_000;

function backoffMs(attempt: number, retryAfter: string | null) {
  const hint = retryAfter?.trim();
  const supplied = hint
    ? /^\d+(?:\.\d+)?$/.test(hint)
      ? Number(hint) * 1000
      : Date.parse(hint) - Date.now()
    : NaN;
  const duration = Number.isFinite(supplied) ? supplied : 500 * 2 ** attempt;
  return Math.round(Math.max(0, Math.min(duration, maximumBackoffMs)));
}

type ErrorKind = "quota" | "model";

/** 从小段 JSON 错误体里辨认不可重试的情况。响应体原文不会进错误消息。 */
async function errorKind(response: Response): Promise<ErrorKind | undefined> {
  if (response.status === 402) return "quota";
  if (response.status === 404) return "model";
  if (![400, 403, 429].includes(response.status) ||
      !response.headers.get("content-type")?.includes("application/json")) return;
  const reader = response.body?.getReader();
  if (!reader) return;
  try {
    const decoder = new TextDecoder();
    let text = "";
    let size = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 16 * 1024) return;
      text += decoder.decode(value, { stream: true });
    }
    const data = JSON.parse(text + decoder.decode())?.error;
    const codes = [data?.code, data?.type];
    if (codes.includes("insufficient_quota") || codes.includes("billing_hard_limit_reached")) return "quota";
    if (codes.includes("model_not_found")) return "model";
  } catch {
    // 不完整的错误体仍然可以按 HTTP 状态分类。
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function errorHint(status: number, kind: ErrorKind | undefined) {
  if (kind === "quota") return "account quota or billing limit exhausted";
  if (kind === "model") return "check the configured model ID and endpoint";
  if (status === 401) return "check the configured API key";
  if (status === 403) return "check model permissions";
  if (status === 429) return "rate limit reached";
  if (status >= 500) return "provider unavailable";
  if (status >= 300 && status < 400) return "redirects are not supported";
  return "check the request and model options";
}

/** 重试用尽后保留状态码，便于上层判断是否切换端点。 */
export class TransientModelHttpError extends Error {
  constructor(readonly status: number, provider: string) {
    super(`${provider} request failed (HTTP ${status}): ${errorHint(status, undefined)}`);
    this.name = "TransientModelHttpError";
  }
}

/** 未收到响应头的连接失败，错误信息中不包含底层请求详情。 */
export class ModelConnectionError extends Error {
  constructor(provider: string) {
    super(`${provider} connection failed; check the endpoint and network`);
    this.name = "ModelConnectionError";
  }
}

async function readJson(response: Response, provider: string) {
  try {
    return await response.json();
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error(`${provider} returned invalid JSON`);
    throw error;
  }
}

/** 把协议请求与目标配置合并后发送，目标配置的模型和限额优先生效。 */
export function createModelSender(
  provider: string,
  endpoint: string,
  headers: Record<string, string>,
  configuration: Record<string, unknown>,
  { timeoutMs, maxRetries = 0, beforeRequest, onRetry, observeLimits, readResponse }: ModelHttpOptions = {},
) {
  const url = new URL(endpoint);
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new TypeError("Model endpoint must use HTTP or HTTPS");
  }
  // 本地调试允许 HTTP。远程端点需要加密传输模型凭据。
  if (url.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
    throw new TypeError("Remote model services require HTTPS");
  }
  if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647)) {
    throw new RangeError("Model timeout must be between 1 and 2147483647 ms");
  }
  if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 5) {
    throw new RangeError("Model retries must be between 0 and 5");
  }

  return async (request: unknown, signal: AbortSignal): Promise<unknown> => {
    signal.throwIfAborted();
    if (request === null || typeof request !== "object" || Array.isArray(request)) {
      throw new TypeError("Model request must be a JSON object");
    }
    const init: RequestInit = {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ ...request, ...configuration }),
      // 目标端点可能携带自定义鉴权头，重定向需要由调用方重新配置。
      redirect: "manual",
    };
    const waitForRetry = async (attempt: number, reason: ModelRetry["reason"], retryAfter: string | null) => {
      signal.throwIfAborted();
      const waitMs = backoffMs(attempt, retryAfter);
      onRetry?.({ attempt: attempt + 2, waitMs, reason });
      await delay(waitMs, undefined, { signal });
    };

    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      await beforeRequest?.(signal);
      signal.throwIfAborted();
      const requestSignal = timeoutMs === undefined ? signal : AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
      let response: Response;
      try {
        response = await fetch(url, { ...init, signal: requestSignal });
      } catch {
        signal.throwIfAborted();
        if (attempt < maxRetries) {
          await waitForRetry(attempt, "connection", null);
          continue;
        }
        requestSignal.throwIfAborted();
        throw new ModelConnectionError(provider);
      }

      let retryAfter: string | null;
      try {
        requestSignal.throwIfAborted();
        if (observeLimits) {
          const limits = providerLimits(response.headers);
          if (limits) observeLimits(limits);
        }
        if (response.ok) {
          // 成功响应开始后只读取这一次，流中断和协议错误直接交给上层。
          const result = await (readResponse ? readResponse(response) : readJson(response, provider));
          requestSignal.throwIfAborted();
          return result;
        }
        const kind = await errorKind(response);
        requestSignal.throwIfAborted();
        if (kind || !retryStatuses.has(response.status)) {
          throw new Error(`${provider} request failed (HTTP ${response.status}): ${errorHint(response.status, kind)}`);
        }
        if (attempt >= maxRetries) throw new TransientModelHttpError(response.status, provider);
        retryAfter = response.headers.get("retry-after");
      } catch (error) {
        requestSignal.throwIfAborted();
        throw error;
      } finally {
        await response.body?.cancel().catch(() => {});
      }
      await waitForRetry(attempt, response.status, retryAfter);
    }
  };
}
