import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { defineTool } from "../src/tools/define-tool";
import { createToolDispatcher } from "../src/tools/dispatch";

test("defineTool generates the input schema and passes parsed values to the handler", async () => {
  let executed = 0;
  const tool = defineTool("summarize", {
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
  assert.equal(tool.definition.id, "summarize");
  assert.equal(tool.definition.input.kind, "json");
  assert.deepEqual(tool.definition.input.schema.required, ["label"]);

  const { execute } = createToolDispatcher([tool]);
  const signal = new AbortController().signal;
  const call = { id: "call", name: "summarize" };
  const invalid = await execute({ ...call, input: { label: "" } }, signal);
  assert.match(JSON.stringify(invalid), /invalid_tool_input/);
  assert.equal(executed, 0);
  assert.equal(await execute({ ...call, input: { label: "Items" } }, signal), "Items: 3");
  assert.equal(executed, 1);
});
