import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { compatibleProvider } from "../scripts/kernel/provider";

test("Chat Completions exposes refusals and rejects refused tool calls in JSON and SSE", async () => {
  let stream = false;
  let finish = "stop";
  let calls = false;
  let requests = 0;
  const refusal = "This operation cannot be performed.";
  const server = createServer((req, res) => {
    req.resume();
    requests++;
    const tool = { id: "call", type: "function", function: { name: "mutate", arguments: "{}" } };
    const message = { content: null, refusal, ...(calls ? { tool_calls: [tool] } : {}) };
    if (stream) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const delta = { ...message, ...(calls ? { tool_calls: [{ ...tool, index: 0 }] } : {}) };
      res.end("data: " + JSON.stringify({ choices: [{ delta, finish_reason: finish }] }) + "\n\ndata: [DONE]\n\n");
    } else {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { role: "assistant", ...message }, finish_reason: finish }] }));
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const generate = compatibleProvider({ baseUrl, model: "test", maxTokens: 100, timeoutMs: 5000 });
    for (const mode of [false, true]) {
      stream = mode;
      finish = "stop";
      calls = false;
      const chunks: string[] = [];
      const result = await generate([], [], AbortSignal.timeout(5000), text => chunks.push(text));
      assert.equal(result.content, refusal);
      if (stream) assert.equal(chunks.join(""), refusal);
      calls = true;
      finish = "tool_calls";
      await assert.rejects(generate([], [], AbortSignal.timeout(5000)), /refusal cannot include tool calls/);
      calls = false;
      finish = "content_filter";
      await assert.rejects(generate([], [], AbortSignal.timeout(5000)), /blocked by the provider content filter/);
    }
    assert.equal(requests, 6);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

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
