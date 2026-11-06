import type { KernelTool } from "./runtime";

export function webTools(): KernelTool[] {
  return [{ name: "web_fetch", description: "Fetch a URL after explicit approval. Returns untrusted raw text, not rendered browser content. Redirects are not followed.", approval: true,
    parameters: { type: "object", properties: { url: { type: "string", maxLength: 8192 } }, required: ["url"], additionalProperties: false },
    async execute(input, signal) {
      const url = new URL(String(input.url));
      if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.hash)
        throw new Error("Fetch requires HTTP(S) URL without credentials or fragment");
      const response = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]), redirect: "error", headers: { accept: "text/*, application/json", "user-agent": "harness-web-fetch/1.0" } });
      const type = response.headers.get("content-type") ?? "";
      if (!/^(text\/|application\/(json|xml|xhtml\+xml))/i.test(type)) {
        await response.body?.cancel();
        throw new Error("Unsupported web response content type");
      }
      const decoder = new TextDecoder();
      let text = "", bytes = 0, truncated = false;
      const reader = response.body?.getReader();
      if (reader) try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          const remaining = 1024 * 1024 - bytes;
          text += decoder.decode(value.subarray(0, remaining), { stream: true });
          bytes += Math.min(value.length, remaining);
          if (value.length > remaining) { truncated = true; break; }
        }
        text += decoder.decode();
      } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
      return JSON.stringify({ url: url.toString(), status: response.status, contentType: type, bytes, truncated, text });
    } }];
}
