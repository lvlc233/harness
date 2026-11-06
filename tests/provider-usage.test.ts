import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { compatibleProvider } from "../scripts/kernel/provider";

test("provider retains reported usage from a final SSE frame with no choices", async () => {
  let finish = "stop";
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`data: {"choices":[{"delta":{"content":"done"},"finish_reason":"${finish}"}]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":11,"completion_tokens":7,"total_tokens":18,"completion_tokens_details":{"reasoning_tokens":3}}}\n\ndata: [DONE]\n\n`);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const generate = compatibleProvider({ baseUrl: `http://127.0.0.1:${(server.address() as {port:number}).port}`, model: "test", maxTokens: 100, timeoutMs: 1000 });
    const result = await generate([], [], new AbortController().signal);
    assert.deepEqual(result.usage, { inputTokens: 11, outputTokens: 7, totalTokens: 18, reasoningTokens: 3 });
    finish = "length";
    await assert.rejects(generate([], [], new AbortController().signal), /Model reached its output token limit/);
  } finally { server.close(); server.closeAllConnections(); }
});
