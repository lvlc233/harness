import { test } from "node:test";
import assert from "node:assert/strict";
import { completedResponse, responsesInput } from "../scripts/kernel/responses-codec";

test("Responses reasoning survives serialized history and is scoped to its endpoint and model", () => {
  const output = [
    { type: "reasoning", id: "r", summary: [], encrypted_content: "opaque" },
    { type: "function_call", call_id: "call", name: "read", arguments: "{}", status: "completed" },
  ];
  const message = completedResponse({ status: "completed", output });
  message.responsesReplay = { ...message.responsesReplay!, provider: "endpoint", model: "m" };
  const history = JSON.parse(JSON.stringify([message, { role: "tool", content: "result", tool_call_id: "call" }]));
  assert.deepEqual(responsesInput(history, [], { provider: "endpoint", model: "m" }).input, [
    ...output, { type: "function_call_output", call_id: "call", output: "result" },
  ]);
  for (const identity of [{ provider: "other", model: "m" }, { provider: "endpoint", model: "other" }]) {
    const input = responsesInput(history, [], identity).input;
    assert(!JSON.stringify(input).includes("opaque"));
    assert.equal((input[0] as { type: string }).type, "function_call");
  }
});