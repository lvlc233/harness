import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { test } from "node:test";
import { createAnthropicModel, createOpenAIModel } from "../src/providers/targets";
import { bindModelTools } from "../src/service/model-tools";
import { tool } from "../src/tools/tool";

test("model targets send protocol-specific HTTP requests and return tool results", async t => {
  const seen: { path?: string; method?: string; headers: IncomingHttpHeaders; body: string }[] = [];
  const reasoning = { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "opaque" };
  const responseCall = { type: "function_call", call_id: "call_r", name: "double", arguments: '{"value":3}' };
  const messageCall = { type: "tool_use", id: "call_m", name: "double", input: { value: 3 } };
  const replies: unknown[] = [
    { status: "completed", output: [reasoning, responseCall] },
    { status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "6" }] }] },
    { stop_reason: "tool_use", content: [messageCall] },
    { stop_reason: "end_turn", content: [{ type: "text", text: "6" }] },
  ];
  const server = createServer(async (request, response) => {
    let body = "";
    request.setEncoding("utf8");
    for await (const chunk of request) body += chunk;
    seen.push({ path: request.url, method: request.method, headers: request.headers, body });
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(replies.shift()));
  });
  t.after(() => new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
  }));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  const targets = [
    createOpenAIModel({ endpoint: origin + "/v1/responses", model: "openai-test", apiKey: "test-openai" }),
    createAnthropicModel({
      endpoint: origin + "/v1/messages", model: "claude-test", apiKey: "test-anthropic",
      maxTokens: 64, apiVersion: "2023-06-01", workspaceId: "test-workspace",
    }),
  ];
  const double = tool("double", {
    description: "Double a number.",
    input: { value: "number" },
    execute: ({ value }) => value * 2,
  });
  for (const model of targets) {
    const execute = bindModelTools(model, [double]).createLoop(2);
    assert.equal(await execute("Double 3.", { signal: new AbortController().signal }), "6");
  }

  assert.deepEqual(seen.map(request => [request.method, request.path]), [
    ["POST", "/v1/responses"], ["POST", "/v1/responses"], ["POST", "/v1/messages"], ["POST", "/v1/messages"],
  ]);
  const [first, second, third, fourth] = seen;
  assert.equal(first.headers.authorization, "Bearer test-openai");
  assert.equal(third.headers["x-api-key"], "test-anthropic");
  assert.equal(third.headers["anthropic-version"], "2023-06-01");
  assert.equal(third.headers["anthropic-workspace-id"], "test-workspace");
  const responses = JSON.parse(first.body);
  assert.equal(responses.model, "openai-test");
  assert.equal(responses.store, false);
  assert.deepEqual(responses.include, ["reasoning.encrypted_content"]);
  assert.deepEqual(JSON.parse(second.body).input.slice(1), [
    reasoning, responseCall, { type: "function_call_output", call_id: "call_r", output: "6" },
  ]);
  const messages = JSON.parse(third.body);
  assert.equal(messages.model, "claude-test");
  assert.equal(messages.max_tokens, 64);
  assert.deepEqual(JSON.parse(fourth.body).messages.at(-1), {
    role: "user", content: [{ type: "tool_result", tool_use_id: "call_m", content: "6" }],
  });
});
