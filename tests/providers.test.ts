import assert from "node:assert/strict";
import test from "node:test";
import { connectModel } from "../src/providers/connect.ts";
import { createAssembly } from "../src/harness/assembly.ts";
import { modelsCapability, type Models } from "../src/providers/plugin.ts";
import { anthropicMessagesProtocol } from "../src/providers/anthropic-messages.ts";
import type { ModelRequest } from "../src/providers/contract.ts";
import { openAIChatCompletionsProtocol } from "../src/providers/openai-chat-completions.ts";
import { openAIResponsesProtocol } from "../src/providers/openai-responses.ts";

const tool = {
  id: "read_file",
  name: "read_file",
  description: "Read a file",
  input: { kind: "json" as const, schema: { type: "object", properties: { path: { type: "string" } } } },
};

function request(items: ModelRequest["items"], extra: Partial<ModelRequest> = {}): ModelRequest {
  return { items, ...extra };
}

test("Chat Completions：条目编成 messages，工具编成 function", () => {
  const body = openAIChatCompletionsProtocol.encode(request([
    { kind: "text", from: "outside", text: "读一下" },
    {
      kind: "native",
      protocol: "chat-completions",
      value: { role: "assistant", content: null, tool_calls: [] },
    },
    { kind: "native", protocol: "responses", value: { type: "reasoning" } },
  ], { instructions: "你是助手", tools: [tool], maxOutputTokens: 64 }), false);

  assert.equal(body.model, undefined);
  assert.deepEqual(body.messages, [
    { role: "system", content: "你是助手" },
    { role: "user", content: "读一下" },
    { role: "assistant", content: null, tool_calls: [] },
  ]);
  assert.deepEqual(body.tools, [{
    type: "function",
    function: { name: "read_file", description: "Read a file", parameters: tool.input.schema },
  }]);
  assert.equal(body.max_completion_tokens, 64);
});

test("Chat Completions：工具调用解出条目，参数坏了也保留调用", () => {
  const reply = openAIChatCompletionsProtocol.decode({
    choices: [{
      finish_reason: "tool_calls",
      message: {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "a", type: "function", function: { name: "read_file", arguments: "{\"path\":\"x\"}" } },
          { id: "b", type: "function", function: { name: "read_file", arguments: "not json" } },
        ],
      },
    }],
    usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
  });

  assert.equal(reply.kind, "tool-calls");
  if (reply.kind !== "tool-calls") return;
  assert.equal(reply.calls[0].inputError, undefined);
  assert.deepEqual(reply.calls[0], { id: "a", name: "read_file", input: { path: "x" } });
  assert.equal(reply.calls[1].inputError, "Function arguments are not valid JSON");
  assert.equal(reply.continuation.length, 1);
  assert.equal(reply.continuation[0].kind, "native");
});

test("Chat Completions：工具结果编成 tool 消息", () => {
  const body = openAIChatCompletionsProtocol.encode(request([
    { kind: "tool-call", call: { id: "a", name: "read_file", input: { path: "x" } } },
    { kind: "tool-result", call: { id: "a", name: "read_file", input: { path: "x" } }, value: "内容" },
  ]), false);

  assert.deepEqual(body.messages, [
    { role: "assistant", content: null, tool_calls: [{ id: "a", type: "function", function: { name: "read_file", arguments: "{\"path\":\"x\"}" } }] },
    { role: "tool", tool_call_id: "a", content: "内容" },
  ]);
});

test("Responses：文本条目分输入与输出，工具结果按调用方式编", () => {
  const body = openAIResponsesProtocol.encode(request([
    { kind: "text", from: "outside", text: "读一下" },
    { kind: "text", from: "agent", text: "好的" },
    { kind: "tool-result", call: { id: "a", name: "read_file", input: {}, native: "function" }, value: { ok: true } },
    { kind: "tool-result", call: { id: "b", name: "raw", input: "", native: "custom" }, value: "text" },
  ], { tools: [tool] }), false);

  assert.deepEqual(body.input, [
    { type: "message", role: "user", content: [{ type: "input_text", text: "读一下" }] },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "好的" }] },
    { type: "function_call_output", call_id: "a", output: "{\"ok\":true}" },
    { type: "custom_tool_call_output", call_id: "b", output: "text" },
  ]);
  assert.equal((body.tools as unknown[]).length, 1);
  assert.equal(body.store, false);
});

test("Responses：推理项作为 native 续接带回", () => {
  const reply = openAIResponsesProtocol.decode({
    status: "completed",
    output: [
      { type: "reasoning", id: "r1", encrypted_content: "…" },
      { type: "function_call", call_id: "a", name: "read_file", arguments: "{\"path\":\"x\"}", status: "completed" },
    ],
  });

  assert.equal(reply.kind, "tool-calls");
  if (reply.kind !== "tool-calls") return;
  assert.deepEqual(reply.calls, [{ id: "a", name: "read_file", input: { path: "x" }, native: "function" }]);
  assert.deepEqual(reply.continuation.map(item => item.kind), ["native", "native"]);
});

test("Anthropic：工具结果并进同一条消息，缺输出上限就报错", () => {
  const items: ModelRequest["items"] = [
    { kind: "text", from: "outside", text: "读" },
    { kind: "tool-result", call: { id: "a", name: "read_file", input: {} }, value: "甲" },
    { kind: "tool-result", call: { id: "b", name: "read_file", input: {} }, value: "乙" },
  ];

  assert.throws(() => anthropicMessagesProtocol.encode(request(items), false), /output token limit/);

  const body = anthropicMessagesProtocol.encode(request(items, { instructions: "指令", maxOutputTokens: 32 }), false);
  assert.equal(body.system, "指令");
  assert.equal(body.max_tokens, 32);
  assert.deepEqual(body.messages, [
    { role: "user", content: [{ type: "text", text: "读" }, { type: "tool_result", tool_use_id: "a", content: "甲" }, { type: "tool_result", tool_use_id: "b", content: "乙" }] },
  ]);
});

test("Anthropic：文本与工具调用解成条目，续接带原始块", () => {
  const text = anthropicMessagesProtocol.decode({
    stop_reason: "end_turn",
    content: [{ type: "text", text: "答" }],
  });
  assert.deepEqual(text, { kind: "final", text: "答" });

  const calls = anthropicMessagesProtocol.decode({
    stop_reason: "tool_use",
    content: [
      { type: "text", text: "想一下" },
      { type: "tool_use", id: "a", name: "read_file", input: { path: "x" } },
    ],
  });
  assert.equal(calls.kind, "tool-calls");
  if (calls.kind !== "tool-calls") return;
  assert.deepEqual(calls.calls, [{ id: "a", name: "read_file", input: { path: "x" } }]);
  assert.deepEqual(calls.continuation, [{
    kind: "native",
    protocol: "anthropic-messages",
    value: { role: "assistant", content: [{ type: "text", text: "想一下" }, { type: "tool_use", id: "a", name: "read_file", input: { path: "x" } }] },
  }]);
});

test("接通一个端点：请求体、回复、用量都走到", async () => {
  const original = globalThis.fetch;
  const seen: { url: string; body: Record<string, unknown>; auth?: string }[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    seen.push({
      url: String(input),
      body: JSON.parse(String(init?.body)),
      auth: (init?.headers as Record<string, string> | undefined)?.authorization,
    });
    return new Response(JSON.stringify({
      choices: [{ finish_reason: "stop", message: { role: "assistant", content: "好了" } }],
      usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
    }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  const usage: number[] = [];
  try {
    const model = connectModel(openAIChatCompletionsProtocol, {
      endpoint: "http://127.0.0.1:9/v1/chat/completions",
      model: "test-model",
      headers: { authorization: "Bearer k" },
      observeUsage: value => usage.push(value.totalTokens),
    });

    const reply = await model.ask(request([{ kind: "text", from: "outside", text: "你好" }]), new AbortController().signal);

    assert.deepEqual(reply, {
      kind: "final",
      text: "好了",
      usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 },
    });
    assert.deepEqual(usage, [5]);
    assert.equal(seen[0].url, "http://127.0.0.1:9/v1/chat/completions");
    assert.equal(seen[0].auth, "Bearer k");
    assert.equal(seen[0].body.model, "test-model");
    assert.deepEqual(seen[0].body.messages, [{ role: "user", content: "你好" }]);
  } finally {
    globalThis.fetch = original;
  }
});

test("供应商能力交出一个按名字开模型的东西", async () => {
  const assembly = createAssembly();
  await assembly.load([{
    id: "models",
    plugin: modelsCapability([{
      id: "fake",
      open: name => ({ id: "fake", ask: async () => ({ kind: "final" as const, text: name }) }),
    }]),
  }]);

  const models = assembly.get<Models>("models");
  assert.ok(models);
  const model = models.open("fake", "m");
  assert.deepEqual(await model.ask({ items: [] }, new AbortController().signal), { kind: "final", text: "m" });

  await assembly.dispose();
});

test("流式：边收边报，回复照样是完整的", async () => {
  const original = globalThis.fetch;
  const frames = [
    'data: {"choices":[{"index":0,"delta":{"content":"你"}}]}\n\n',
    'data: {"choices":[{"index":0,"delta":{"content":"好"},"finish_reason":"stop"}]}\n\n',
    "data: [DONE]\n\n",
  ];
  let body: Record<string, unknown> = {};
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    body = JSON.parse(String(init?.body));
    return new Response(new ReadableStream({
      start(controller) {
        const encoder = new TextEncoder();
        for (const frame of frames) controller.enqueue(encoder.encode(frame));
        controller.close();
      },
    }), { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;

  const deltas: string[] = [];
  try {
    const model = connectModel(openAIChatCompletionsProtocol, {
      endpoint: "http://127.0.0.1:9/v1/chat/completions",
      model: "test-model",
      stream: true,
    });
    const reply = await model.ask(
      request([{ kind: "text", from: "outside", text: "你好" }]),
      new AbortController().signal,
      { onText: delta => deltas.push(delta) },
    );

    assert.deepEqual(deltas, ["你", "好"]);
    assert.deepEqual(reply, { kind: "final", text: "你好" });
    assert.equal(body.stream, true);
    assert.deepEqual(body.stream_options, { include_usage: true });
  } finally {
    globalThis.fetch = original;
  }
});

test("没人看的时候不走流式", async () => {
  const original = globalThis.fetch;
  let body: Record<string, unknown> = {};
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    body = JSON.parse(String(init?.body));
    return new Response(JSON.stringify({
      choices: [{ finish_reason: "stop", message: { role: "assistant", content: "好" } }],
    }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  try {
    const model = connectModel(openAIChatCompletionsProtocol, {
      endpoint: "http://127.0.0.1:9/v1/chat/completions",
      model: "test-model",
      stream: true,
    });
    await model.ask(request([{ kind: "text", from: "outside", text: "你好" }]), new AbortController().signal);
    assert.equal(body.stream, false);
  } finally {
    globalThis.fetch = original;
  }
});
