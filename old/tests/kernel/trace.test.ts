import { test } from "node:test";
import assert from "node:assert/strict";
import { NativeRuntime } from "../../src/kernel/loop";
import type { HostEvent } from "../../src/contract/protocol";

test("model steps emit matching spans and tools reference their model parent", async () => {
  let step = 0;
  const events: HostEvent[] = [];
  const runtime = new NativeRuntime({ maxSteps: 2, tools: [{ name: "read", description: "read", parameters: { type: "object" }, approval: false, async execute() { return "read"; } }],
    async generate() { return ++step === 1 ? { role: "assistant", content: null, tool_calls: [{ id: "c", type: "function", function: { name: "read", arguments: "{}" } }] } : { role: "assistant", content: "done" }; } });
  await runtime.run("work", event => events.push(event), new AbortController().signal);
  const activities = events.filter(event => event.type === "activity");
  const model = activities.find(event => event.label === "Model step 1" && event.status === "done")!;
  assert(model.spanId); assert(Number.isFinite(model.durationMs));
  const tool = activities.find(event => event.callId === "c" && event.status === "done")!;
  assert.equal(tool.parentSpanId, model.spanId); assert(tool.spanId);
});
