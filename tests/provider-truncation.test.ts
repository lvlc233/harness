import { test } from "node:test";
import assert from "node:assert/strict";
import { NativeRuntime, PartialModelError, type KernelMessage } from "../scripts/kernel/runtime";
import { compatibleProvider } from "../scripts/kernel/provider";
import { anthropicProvider } from "../scripts/kernel/provider-anthropic";
import { responsesProvider } from "../scripts/kernel/provider-responses";
import { createCompactor } from "../scripts/kernel/compaction";
import type { HostEvent } from "../src/domain/protocol";

test("output-limited generations retain partial text and billable usage without executing calls", async t => {
  const usage = { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 };
  const partial = "partial useful output";
  const call = { id: "call", type: "function", function: { name: "mutate", arguments: "{" } };
  const sse = (events: object[]) => events.map(event => "data: " + JSON.stringify(event) + "\n\n").join("");
  const config = { baseUrl: "http://localhost", model: "test", maxTokens: 10, timeoutMs: 1000 };
  const cases = [
    { generate: compatibleProvider(config), type: "application/json", body: JSON.stringify({
      choices: [{ finish_reason: "length", message: { role: "assistant", content: partial, tool_calls: [call] } }], usage,
    }) },
    { generate: compatibleProvider(config), type: "text/event-stream", body: sse([
      { choices: [{ delta: { content: partial, tool_calls: [{ index: 0, ...call }] } }] },
      { choices: [{ finish_reason: "length", delta: {} }], usage },
    ]) },
    { generate: anthropicProvider(config), type: "text/event-stream", body: sse([
      { type: "message_start", message: { usage: { input_tokens: 100 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: partial } },
      { type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: { output_tokens: 10 } },
      { type: "message_stop" },
    ]) },
    { generate: responsesProvider(config), type: "text/event-stream", body: sse([
      { type: "response.incomplete", response: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" },
        output: [{ type: "message", role: "assistant", status: "incomplete", content: [{ type: "output_text", text: partial }] },
          { type: "function_call", arguments: "{" }],
        usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 } } },
    ]) },
  ];
  let response = cases[0];
  t.mock.method(globalThis, "fetch", async () => new Response(response.body, { headers: { "content-type": response.type } }));
  for (const item of cases) {
    response = item;
    let saved: KernelMessage[] = [];
    let executions = 0;
    const events: HostEvent[] = [];
    const runtime = new NativeRuntime({ maxSteps: 1, tokenPrice: { input: 1, output: 2 },
      tools: [{ name: "mutate", description: "mutate", parameters: { type: "object" }, approval: false,
        async execute() { executions++; return "changed"; } }],
      generate: item.generate, checkpoint: async messages => { saved = structuredClone(messages); },
    });
    await assert.rejects(runtime.run("work", event => events.push(event), new AbortController().signal), PartialModelError);
    assert.equal(executions, 0);
    assert.match(saved.at(-1)!.content!, /partial useful output.*\n\[Generation incomplete:/);
    assert.equal(saved.at(-1)!.usage?.totalTokens, 110);
    assert.equal(saved.at(-1)!.tool_calls, undefined);
    const cost = events.find(event => event.type === "activity" && event.label === "Model cost (USD)");
    assert.ok(cost?.type === "activity");
    assert.equal(JSON.parse(cost.detail).usd, 0.00012);
    assert.ok(!events.some(event => event.type === "done"));
  }
  const compact = createCompactor({ contextLimit: 10000, maxTokens: 100, minimumOutputTokens: 1,
    send: (messages, signal, retry, budget) => response.generate(messages, [], signal, undefined, retry, undefined, budget) });
  let charged = 0;
  await assert.rejects(compact([{ role: "user", content: "older" }], new AbortController().signal,
    undefined, undefined, batch => { charged += batch.usage?.totalTokens ?? 0; return undefined; }), PartialModelError);
  assert.equal(charged, 110);
});
