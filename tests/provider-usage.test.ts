import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { compatibleProvider } from "../scripts/kernel/provider";

test("provider rejects Chat Completions tool calls inconsistent with the finish reason", async () => {
  const call = { id: "tool-id", type: "function", function: { name: "tool", arguments: "{}" } };
  const malformed = [
    { finish: "stop", calls: [call], error: /finish reason does not match/ },
    { finish: "tool_calls", calls: [], error: /finish reason does not match/ },
    { finish: "tool_calls", calls: [call, call], error: /invalid or duplicate tool call identifiers/ },
    { finish: "tool_calls", calls: [{ ...call, id: " " }], error: /invalid or duplicate tool call identifiers/ },
  ];
  let stream = false;
  let fixture = malformed[0];
  const server = createServer((_req, res) => {
    const { finish, calls } = fixture;
    if (stream) {
      const delta = { content: "answer", tool_calls: calls.map((tool, index) => ({ ...tool, index })) };
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end("data: " + JSON.stringify({ choices: [{ delta, finish_reason: finish }] }) + "\n\ndata: [DONE]\n\n");
    } else {
      const message = { role: "assistant", content: "answer", tool_calls: calls };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message, finish_reason: finish }] }));
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const generate = compatibleProvider({ baseUrl, model: "test", maxTokens: 100, timeoutMs: 5000 });
    for (const useStream of [false, true]) {
      stream = useStream;
      for (fixture of malformed) {
        await assert.rejects(generate([], [], AbortSignal.timeout(5000)), fixture.error);
      }
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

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
