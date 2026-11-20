import assert from "node:assert/strict";
import { test } from "node:test";
import type { ToolBinding } from "../src/contract/tool";
import type { ConversationCodec } from "../src/organizations/conversation/codec";
import { createConversationOrganization } from "../src/organizations/conversation/loop";
import { anthropicMessagesCodec } from "../src/organizations/conversation/protocols/anthropic-messages";
import { createOpenAIResponsesCodec, openAIResponsesCodec } from "../src/organizations/conversation/protocols/openai-responses";
import { openAIChatCompletionsCodec } from "../src/organizations/conversation/protocols/openai-chat-completions";
import { PartialModelError } from "../src/providers/model-usage";

const schema = { type: "object", properties: { value: { type: "number" } }, required: ["value"] };
const definition = {
  id: "fixture.double", name: "double", description: "Double a number",
  input: { kind: "json", schema },
} as const;
const signal = new AbortController().signal;
const control = { signal, wait: () => { throw new Error("unexpected wait"); } };
const append = async () => {};
const ports = { append, runId: "test" };

test("output truncation in complete JSON preserves text and usage without executing tools", async () => {
  const cases = [
    [openAIResponsesCodec, {
      status: "incomplete", incomplete_details: { reason: "max_output_tokens" },
      output: [
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "Partial" }] },
        { type: "function_call", call_id: "cut", name: "double", arguments: "{" },
      ],
      usage: { input_tokens: 7, output_tokens: 3, total_tokens: 10 },
    }],
    [openAIChatCompletionsCodec, {
      choices: [{ finish_reason: "length", message: { role: "assistant", content: "Partial",
        tool_calls: [{ id: "cut", type: "function", function: { name: "double", arguments: "{" } }],
      } }],
      usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
    }],
    [anthropicMessagesCodec, {
      stop_reason: "max_tokens",
      content: [{ type: "text", text: "Partial" }, { type: "tool_use", id: "cut", name: "double", input: {} }],
      usage: { input_tokens: 7, output_tokens: 3 },
    }],
  ] as const;
  for (const [codec, payload] of cases) {
    const organize = createConversationOrganization<string>({
      model: { codec, async send() { return payload; } },
      tools: [{
        definition,
        async execute() { assert.fail("Truncated tool call executed"); },
      }],
      maxSteps: 2,
    });
    await assert.rejects(organize([], ports)("double 3", control), error =>
      error instanceof PartialModelError && error.partialText === "Partial" && error.usage?.totalTokens === 10);
  }
});

function fixture(codec: ConversationCodec, responses: unknown[]) {
  const requests: unknown[] = [];
  const executed: unknown[] = [];
  const binding: ToolBinding = {
    definition,
    async execute(input) {
      executed.push(input);
      assert.deepEqual(input, { value: 3 });
      return { value: 6 };
    },
  };
  const organize = createConversationOrganization<string>({
    model: {
      codec,
      async send(request) {
        requests.push(request);
        return responses.shift();
      },
    },
    tools: [binding],
    maxSteps: 3,
  });
  return { requests, executed, run: () => organize([], ports)("double 3", control) };
}

test("Responses preserves native continuation and correlates a tool result", async () => {
  const reasoning = { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "opaque" };
  const call = { type: "function_call", id: "fc_1", call_id: "call_1", name: "double", arguments: '{"value":3}' };
  const { requests, executed, run } = fixture(openAIResponsesCodec, [
    { status: "completed", output: [reasoning, call] },
    { status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "6" }] }] },
  ]);
  assert.equal(await run(), "6");
  assert.deepEqual(executed, [{ value: 3 }]);
  const tools = [{ type: "function", name: "double", description: definition.description, parameters: schema, strict: false }];
  const user = { role: "user", content: "double 3" };
  assert.deepEqual(requests, [
    { tools, input: [user] },
    { tools, input: [user, reasoning, call, { type: "function_call_output", call_id: "call_1", output: '{"value":6}' }] },
  ]);
});

test("Messages retains native blocks and groups invalid-input and success results", async () => {
  const content = [
    { type: "thinking", thinking: "reasoning", signature: "opaque" },
    { type: "tool_use", id: "toolu_bad", name: "double", input: { value: "3" } },
    { type: "tool_use", id: "toolu_ok", name: "double", input: { value: 3 } },
  ];
  const { requests, executed, run } = fixture(anthropicMessagesCodec, [
    { stop_reason: "tool_use", content },
    { stop_reason: "end_turn", content: [{ type: "text", text: "6" }] },
  ]);
  assert.equal(await run(), "6");
  assert.deepEqual(executed, [{ value: 3 }]);
  const tools = [{ name: "double", description: definition.description, input_schema: schema }];
  const user = { role: "user", content: [{ type: "text", text: "double 3" }] };
  assert.deepEqual(requests, [
    { tools, messages: [user] },
    { tools, messages: [user, { role: "assistant", content }, { role: "user", content: [
      { type: "tool_result", tool_use_id: "toolu_bad", content: '{"error":"invalid_tool_input","message":"data/value must be number"}' },
      { type: "tool_result", tool_use_id: "toolu_ok", content: '{"value":6}' },
    ] }] },
  ]);
});

test("a tool unsupported by the target cannot execute even if the model names it", async () => {
  const textTool = { ...definition, input: { kind: "text" } } as const;
  let requestCount = 0;
  const organize = createConversationOrganization<string>({
    model: {
      codec: createOpenAIResponsesCodec({ customTools: false }),
      async send(request) {
        if (requestCount++ === 0) {
          assert.equal(Object.hasOwn(request as object, "tools"), false);
          return { status: "completed", output: [
            { type: "custom_tool_call", call_id: "c1", name: "double", input: "3" },
          ] };
        }
        assert.match(JSON.stringify(request), /unknown_tool/);
        return { status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "unavailable" }] }] };
      },
    },
    tools: [{ definition: textTool, async execute() { assert.fail("Unavailable tool executed"); } }],
    maxSteps: 2,
  });
  assert.equal(organize.unavailable[0]?.tool.id, textTool.id);
  assert.equal(await organize([], ports)("double 3", control), "unavailable");
});
