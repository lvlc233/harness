/** 把协议请求与目标配置合并后发送，目标配置的模型和限额优先生效。 */
export function createModelSender(
  provider: string,
  endpoint: string,
  headers: Record<string, string>,
  configuration: Record<string, unknown>,
) {
  const url = new URL(endpoint);
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new TypeError("Model endpoint must use HTTP or HTTPS");
  }

  return async (request: unknown, signal: AbortSignal): Promise<unknown> => {
    signal.throwIfAborted();
    if (request === null || typeof request !== "object" || Array.isArray(request)) {
      throw new TypeError("Model request must be a JSON object");
    }
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ ...request, ...configuration }),
      // 目标端点可能携带自定义鉴权头，重定向需要由调用方重新配置。
      redirect: "error",
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`${provider} request failed (HTTP ${response.status})`);
    }

    try {
      return await response.json();
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof SyntaxError) throw new Error(`${provider} returned invalid JSON`);
      throw error;
    }
  };
}
