import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { PartialModelError, type ModelUsage } from "../src/providers/model-usage";
import { createAnthropicModel, createOpenAIChatModel, createOpenAIModel, type ModelGeneration } from "../src/organizations/conversation/protocols/targets";
import { createConversationOrganization } from "../src/organizations/conversation/loop";
import { tool } from "../src/tools/tool";

const responsesCall = { type: "function_call", call_id: "call_r", name: "double", arguments: '{"value":3}' };
const reasoning = { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "opaque" };
const responsesUsage = { input_tokens: 7, output_tokens: 3, total_tokens: 10 };
const responsesFinal = { type: "message", role: "assistant", content: [{ type: "output_text", text: "6" }] };
const chatUsage = { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 };

function messageStart() {
  return { type: "message_start", message: { role: "assistant", content: [], usage: { input_tokens: 7, output_tokens: 0 } } };
}

function messageEnd(stopReason: string) {
  return [
    { type: "message_delta", delta: { stop_reason: stopReason }, usage: { output_tokens: 3 } },
    { type: "message_stop" },
  ];
}

test("all model protocols execute tools only after their stream completes", async t => {
  const streams = new Map<string, unknown[][]>([
    ["/responses", [
      [{ type: "response.completed", response: { status: "completed", output: [reasoning, responsesCall], usage: responsesUsage } }],
      [
        { type: "response.output_text.delta", delta: "6" },
        { type: "response.completed", response: { status: "completed", output: [responsesFinal], usage: responsesUsage } },
      ],
    ]],
    ["/chat/completions", [
      [
        { choices: [{ index: 0, delta: { role: "assistant", tool_calls: [
          { index: 0, id: "call_c", type: "function", function: { name: "double", arguments: '{"value":' } },
        ] }, finish_reason: null }] },
        { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "3}" } }] }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
        { choices: [], usage: chatUsage },
        "[DONE]",
      ],
      [
        { model: "actual-chat", choices: [{ index: 0, delta: { role: "assistant", content: "6" }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
        { choices: [], usage: chatUsage },
        "[DONE]",
      ],
    ]],
    ["/messages", [
      [
        messageStart(),
        { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "working" } },
        { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "opaque" } },
        { type: "content_block_stop", index: 0 },
        { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "call_m", name: "double", input: {} } },
        { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"value":' } },
        { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "3}" } },
        { type: "content_block_stop", index: 1 },
        ...messageEnd("tool_use"),
      ],
      [
        messageStart(),
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "6" } },
        { type: "content_block_stop", index: 0 },
        ...messageEnd("end_turn"),
      ],
    ]],
    ["/truncated", [[
      { type: "response.output_text.delta", delta: "Partial" },
      { type: "response.incomplete", response: {
        status: "incomplete", incomplete_details: { reason: "max_output_tokens" },
        output: [responsesCall], usage: responsesUsage,
      } },
    ]]],
  ]);
  const requests = new Map<string, string[]>();
  let retries = 0;
  const server = createServer(async (request, response) => {
    const path = request.url ?? "";
    const bodies = requests.get(path) ?? [];
    requests.set(path, bodies);
    let body = "";
    request.setEncoding("utf8");
    for await (const chunk of request) body += chunk;
    bodies.push(body);
    if (path === "/responses" && bodies.length === 1) {
      retries++;
      response.writeHead(429, { "retry-after": "0", "x-ratelimit-remaining-requests": "0" });
      response.end();
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const event of streams.get(path)?.shift() ?? []) {
      response.write(`data: ${typeof event === "string" ? event : JSON.stringify(event)}\r\n\r\n`);
    }
    response.end();
  });
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  const text: string[] = [];
  const usage: ModelUsage[] = [];
  const limits: unknown[] = [];
  const retryEvents: unknown[] = [];
  const generations: ModelGeneration[] = [];
  let admitted = 0;
  const base = {
    apiKey: "test", model: "local", timeoutMs: 5000,
    stream: { onText: (delta: string) => text.push(delta) },
    observeUsage: (value: ModelUsage) => usage.push(value),
    observeGeneration: (source: ModelGeneration) => generations.push(source),
  };
  const targets = [
    createOpenAIModel({
      ...base, endpoint: origin + "/responses", maxRetries: 1,
      beforeRequest: async () => { admitted++; },
      onRetry: event => retryEvents.push(event),
      observeLimits: limitsValue => limits.push(limitsValue),
      reasoningEffort: "low", outputSchema: { name: "answer", schema: { type: "object" } },
    }),
    createOpenAIChatModel({ ...base, endpoint: origin + "/chat/completions" }),
    createAnthropicModel({ ...base, endpoint: origin + "/messages", maxTokens: 64 }),
  ];
  let calls = 0;
  const double = tool("double", {
    description: "Double a number.",
    input: { value: "number" },
    execute: ({ value }) => { calls++; return value * 2; },
  });
  const signal = new AbortController().signal;
  const control = { signal, wait: () => { throw new Error("unexpected wait"); } };
  const append = async () => {};
  const ports = { append, runId: "test" };
  for (const target of targets) {
    const organize = createConversationOrganization<string>({ model: target, tools: [double], maxSteps: 2 });
    assert.equal(await organize([], ports)("Double 3.", control), "6");
  }
  assert.equal(calls, 3);
  assert.equal(retries, 1);
  assert.equal(admitted, 3);
  assert.deepEqual(retryEvents, [{ attempt: 2, waitMs: 0, reason: 429 }]);
  assert.deepEqual(generations[3], {
    protocol: "chat-completions", origin, requestedModel: "local", reportedModel: "actual-chat",
  });
  assert.match(JSON.stringify(limits), /"remaining":0/);
  assert.equal(text.join(""), "666");
  assert.deepEqual(usage.map(entry => entry.totalTokens), [10, 10, 10, 10, 10, 10]);
  const responseRequests = requests.get("/responses")!;
  assert.equal(responseRequests[0], responseRequests[1]);
  assert.deepEqual(JSON.parse(responseRequests[1]).text.format, {
    type: "json_schema", strict: true, name: "answer", schema: { type: "object" },
  });
  assert.deepEqual(JSON.parse(responseRequests[1]).reasoning, { effort: "low" });
  assert.deepEqual(JSON.parse(responseRequests[2]).input.slice(1), [
    reasoning, responsesCall, { type: "function_call_output", call_id: "call_r", output: "6" },
  ]);
  const chatRequests = requests.get("/chat/completions")!;
  assert.equal(JSON.parse(chatRequests[0]).stream_options.include_usage, true);
  assert.deepEqual(JSON.parse(chatRequests[1]).messages.at(-1), { role: "tool", tool_call_id: "call_c", content: "6" });
  const messageRequests = requests.get("/messages")!;
  assert.deepEqual(JSON.parse(messageRequests[1]).messages[1].content[0], {
    type: "thinking", thinking: "working", signature: "opaque",
  });

  const truncated = createOpenAIModel({ ...base, endpoint: origin + "/truncated" });
  const truncatedLoop = createConversationOrganization<string>({ model: truncated, tools: [double], maxSteps: 2 });
  await assert.rejects(truncatedLoop([], ports)("Double 3.", control), error =>
    error instanceof PartialModelError && error.partialText === "Partial" && error.usage?.totalTokens === 10);
  assert.equal(calls, 3);
});
