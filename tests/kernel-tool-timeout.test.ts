import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { NativeRuntime } from "../scripts/kernel/runtime";

test("tool deadline aborts cooperative work and returns a timeout result to the model", async () => {
  let step = 0, cleaned = false;
  const timings: unknown[] = [];
  const runtime = new NativeRuntime({ maxSteps: 2, toolTimeoutMs: 10, tools: [{ name: "slow", description: "slow", approval: false, parameters: { type: "object" },
    async execute(_input, signal) { try { await delay(1000, undefined, { signal }); return "unexpected"; } finally { cleaned = true; } },
  }], async generate(messages) {
    if (++step === 1) return { role: "assistant", content: null, tool_calls: [{ id: "call", type: "function", function: { name: "slow", arguments: "{}" } }] };
    assert(cleaned);
    assert.equal(JSON.parse(messages.at(-1)!.content!).error.code, "tool_timeout");
    return { role: "assistant", content: "tool timed out" };
  } });
  await runtime.run("work", event => {
    if (event.type === "activity" && event.status === "error") timings.push(event);
  }, new AbortController().signal);
  assert.equal(timings.length, 1);
  assert.equal((timings[0] as any).callId, "call");
  assert.equal((timings[0] as any).errorCode, "tool_timeout");
  assert(Number.isFinite((timings[0] as any).durationMs));
});
