import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { anthropicProvider } from "../scripts/kernel/provider-anthropic";
import { responsesProvider } from "../scripts/kernel/provider-responses";

test("Messages and Responses reject malformed tool call identities before creating a turn", async () => {
  const server = createServer((req, res) => {
    req.resume();
    const messages = [
      { type: "message_start", message: {} },
      ...[0, 1].flatMap(index => [
        { type: "content_block_start", index, content_block: { type: "tool_use", id: "duplicate", name: "read", input: {} } },
        { type: "content_block_stop", index },
      ]),
      { type: "message_delta", delta: { stop_reason: "tool_use" } },
      { type: "message_stop" },
    ];
    const responses = [{ type: "response.completed", response: {
      status: "completed", output: [{ type: "function_call", call_id: "id", name: " \t ", arguments: "{}" }],
    } }];
    const events = req.url === "/v1/messages" ? messages : responses;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(events.map(event => "data: " + JSON.stringify(event) + "\n\n").join(""));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const config = {
      baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
      model: "fixture", maxTokens: 100, timeoutMs: 5000,
    };
    for (const createProvider of [anthropicProvider, responsesProvider]) {
      await assert.rejects(createProvider(config)([], [], AbortSignal.timeout(5000)), /invalid or duplicate tool call identifiers/);
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("Messages tool calls stream into kernel messages and round trip as native tool results", async () => {
  const requests: unknown[] = [];
  const server = createServer(async (req, res) => {
    assert.equal(req.url, "/v1/messages");
    assert.equal(req.headers["x-api-key"], "fixture-key");
    assert.equal(req.headers.authorization, undefined);
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (event: object) => res.write("data: " + JSON.stringify(event) + "\r\n\r\n");
    send({ type: "message_start", message: { usage: { input_tokens: 3, cache_read_input_tokens: 5, output_tokens: 1 } } });
    send({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
    send({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "检查" } });
    send({ type: "content_block_stop", index: 0 });
    if (requests.length === 1) {
      send({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "read_file", input: {} } });
      for (const part of ['{"path":', '"README.md"}']) {
        send({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: part } });
      }
      send({ type: "content_block_stop", index: 1 });
    }
    send({ type: "message_delta", delta: { stop_reason: requests.length === 1 ? "tool_use" : "end_turn" }, usage: { output_tokens: 7 } });
    send({ type: "message_stop" });
    res.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const generate = anthropicProvider({
      baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
      model: "fixture", apiKey: "fixture-key", maxTokens: 100, timeoutMs: 1000,
    });
    const signal = new AbortController().signal;
    const history = [{ role: "system", content: "Rules" }, { role: "user", content: "Read" }] as const;
    const parameters = { type: "object", properties: { path: { type: "string" } }, required: ["path"] };
    const tools = [{ name: "read_file", description: "Read", parameters, approval: false, execute: async () => "" }];
    const chunks: string[] = [];
    const first = await generate([...history], tools, signal, chunk => chunks.push(chunk));
    assert.deepEqual(chunks, ["检查"]);
    assert.deepEqual(first.usage, { inputTokens: 8, outputTokens: 7, totalTokens: 15, cacheReadTokens: 5 });
    assert.deepEqual(first.tool_calls, [{
      id: "toolu_1", type: "function", function: { name: "read_file", arguments: '{"path":"README.md"}' },
    }]);
    await generate([...history, first, { role: "tool", tool_call_id: "toolu_1", content: "actual contents" },
      { role: "user", content: "Continue" }], tools, signal);
    assert.deepEqual(requests[1], {
      model: "fixture", max_tokens: 100, stream: true, system: "Rules",
      tools: [{ name: "read_file", description: "Read", input_schema: parameters }],
      messages: [
        { role: "user", content: [{ type: "text", text: "Read" }] },
        { role: "assistant", content: [{ type: "text", text: "检查" }, { type: "tool_use", id: "toolu_1", name: "read_file", input: { path: "README.md" } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "actual contents" }, { type: "text", text: "Continue" }] },
      ],
    });
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

test("Messages rejects a truncated tool turn and closes a cancelled stream", async () => {
  let holdOpen = false;
  let disconnected: Promise<unknown>;
  const server = createServer((_req, res) => {
    disconnected = once(res, "close");
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (event: object) => res.write("data: " + JSON.stringify(event) + "\n\n");
    send({ type: "message_start", message: {} });
    send({ type: "content_block_start", index: 0, content_block: { type: "text", text: "partial" } });
    if (holdOpen) return;
    send({ type: "content_block_stop", index: 0 });
    send({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_2", name: "terminal", input: {} } });
    send({ type: "message_delta", delta: { stop_reason: "tool_use" } });
    res.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const generate = anthropicProvider({
      baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
      model: "fixture", maxTokens: 100, timeoutMs: 1000, maxRetries: 0,
    });
    const messages = [{ role: "user" as const, content: "Check" }];
    await assert.rejects(generate(messages, [], new AbortController().signal), /incomplete/);
    holdOpen = true;
    const controller = new AbortController();
    await assert.rejects(generate(messages, [], controller.signal, () => controller.abort()), { name: "AbortError" });
    await disconnected!;
  } finally {
    server.close();
    server.closeAllConnections();
  }
});
