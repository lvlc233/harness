import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { tool } from "../src/tools/tool";
import { anthropicMessagesCodec } from "../src/organizations/conversation/protocols/anthropic-messages";
import { openAIResponsesCodec } from "../src/organizations/conversation/protocols/openai-responses";
import { createToolDispatcher } from "../src/tools/dispatch";

test("tool uses Zod to generate declarations and pass parsed values to the handler", async () => {
  let executed = 0;
  const summarize = tool("summarize", {
    description: "Summarize a set of items.",
    input: z.strictObject({
      count: z.number().int().default(3),
      label: z.string().refine(value => value.length > 0, "A label is required"),
    }),
    execute: ({ count, label }) => {
      executed++;
      return `${label}: ${count.toFixed()}`;
    },
  });
  assert.equal(summarize.definition.id, "summarize");
  assert.equal(summarize.definition.input.kind, "json");
  assert.deepEqual(summarize.definition.input.schema.required, ["label"]);

  const { execute } = createToolDispatcher([summarize]);
  const signal = new AbortController().signal;
  const call = { id: "call", name: "summarize" };
  const invalid = await execute({ ...call, input: { label: "" } }, signal);
  assert.match(JSON.stringify(invalid), /invalid_tool_input/);
  assert.equal(executed, 0);
  assert.equal(await execute({ ...call, input: { label: "Items" } }, signal), "Items: 3");
  assert.equal(executed, 1);
});

test("tool shorthand creates a strict model schema and infers primitive arguments", async () => {
  let calls = 0;
  const add = tool("add", {
    description: "Add two numbers and attach a label.",
    input: { a: "number", b: "number", label: "string", rounded: "boolean" },
    execute: ({ a, b, label, rounded }) => {
      calls++;
      const sum = a + b;
      return label.toUpperCase() + ": " + (rounded ? sum.toFixed() : sum);
    },
  });
  const { input } = add.definition;
  assert.equal(input.kind, "json");
  assert.deepEqual(input.schema, {
    type: "object",
    properties: { a: { type: "number" }, b: { type: "number" }, label: { type: "string" }, rounded: { type: "boolean" } },
    required: ["a", "b", "label", "rounded"],
    additionalProperties: false,
  });
  const responses = openAIResponsesCodec.declare(add.definition);
  const messages = anthropicMessagesCodec.declare(add.definition);
  assert.equal(responses.type, "supported");
  assert.equal(messages.type, "supported");
  assert.deepEqual((responses.value as { parameters: unknown }).parameters, input.schema);
  assert.deepEqual((messages.value as { input_schema: unknown }).input_schema, input.schema);

  const { execute } = createToolDispatcher([add]);
  const signal = new AbortController().signal;
  const call = { id: "call", name: "add" };
  const valid = { a: 2, b: 3, label: "sum", rounded: false };
  for (const input of [{ ...valid, a: "2" }, { ...valid, extra: true }, { a: 2, b: 3, label: "sum" }]) {
    assert.match(JSON.stringify(await execute({ ...call, input }, signal)), /invalid_tool_input/);
  }
  assert.equal(calls, 0);
  assert.equal(await execute({ ...call, input: valid }, signal), "SUM: 5");
  assert.equal(calls, 1);
});
