import { test } from "node:test";
import assert from "node:assert/strict";
import { readResponsesStream, responsesInput } from "../scripts/kernel/responses-codec";

function stream(...events: object[]) {
  const bytes = Buffer.from(events.map(event => "data: " + JSON.stringify(event) + "\r\n\r\n").join(""));
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (let offset = 0; offset < bytes.length; offset += 7) controller.enqueue(bytes.subarray(offset, offset + 7));
      controller.close();
    },
  });
}

test("Responses stream separates output item IDs from tool call IDs and retains usage", async () => {
  const chunks: string[] = [];
  const assistant = await readResponsesStream(stream(
    { type: "response.output_text.delta", delta: "检查" },
    { type: "response.function_call_arguments.delta", item_id: "fc_item", delta: '{"path":' },
    { type: "response.completed", response: {
      status: "completed",
      output: [
        { type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "检查" }] },
        { type: "function_call", id: "fc_item", call_id: "call_read", status: "completed", name: "read_file", arguments: '{"path":"README.md"}' },
      ],
      usage: { input_tokens: 4, output_tokens: 6, total_tokens: 10, input_tokens_details: { cached_tokens: 3 },
        output_tokens_details: { reasoning_tokens: 2 } },
    } },
  ), text => chunks.push(text));
  assert.deepEqual(chunks, ["检查"]);
  assert.deepEqual(assistant.usage, { inputTokens: 4, outputTokens: 6, totalTokens: 10, cacheReadTokens: 3, reasoningTokens: 2 });
  assert.deepEqual(responsesInput([assistant, { role: "tool", tool_call_id: "call_read", content: "read result" }], []), {
    input: [
      { role: "assistant", content: "检查" },
      { type: "function_call", call_id: "call_read", name: "read_file", arguments: '{"path":"README.md"}' },
      { type: "function_call_output", call_id: "call_read", output: "read result" },
    ],
  });
});

test("Responses stream rejects disconnect after an output item is done", async () => {
  await assert.rejects(readResponsesStream(stream({
    type: "response.output_item.done",
    item: { type: "function_call", call_id: "call_mutate", name: "terminal", arguments: "{}" },
  })), /without a completed response/);
});
