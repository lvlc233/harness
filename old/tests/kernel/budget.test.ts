import { test } from "node:test";
import assert from "node:assert/strict";
import { NativeRuntime } from "../../src/kernel/loop";
import type { HostEvent } from "../../src/contract/protocol";
import { summarizeCost } from "../../src/run/cost";
import type { HarnessRun } from "../../src/contract/harness";

test("reported token budget prevents tool side effects after the limit", async () => {
  let executions = 0;
  const runtime = new NativeRuntime({ maxSteps: 3, maxTotalTokens: 10, tools: [{
    name: "mutate", description: "mutation", approval: false, parameters: { type: "object" },
    async execute() { executions++; return "changed"; },
  }], async generate() { return { role: "assistant", content: "", usage: { inputTokens: 8, outputTokens: 2, totalTokens: 10 },
    tool_calls: [{ id: "call", type: "function", function: { name: "mutate", arguments: "{}" } }] }; } });
  await assert.rejects(runtime.run("work", () => {}, new AbortController().signal), /token budget/i);
  assert.equal(executions, 0);
});

test("cost budget prices cache reads separately and stops before the returned tool executes", async () => {
  const events: HostEvent[] = [];
  let executions = 0;
  const runtime = new NativeRuntime({
    maxSteps: 2, maxCostUsd: 0.001,
    tokenPrice: { input: 2, output: 4, cacheRead: 0.5 },
    tools: [{
      name: "mutate", description: "mutation", approval: false, parameters: { type: "object" },
      async execute() { executions++; return "changed"; },
    }],
    async generate() {
      return { role: "assistant", content: "", usage: { inputTokens: 1000, outputTokens: 100, totalTokens: 1100, cacheReadTokens: 400 },
        tool_calls: [{ id: "call", type: "function", function: { name: "mutate", arguments: "{}" } }] };
    },
  });
  await assert.rejects(runtime.run("work", event => events.push(event), new AbortController().signal), /cost budget reached/);
  assert.equal(executions, 0);
  assert.deepEqual(summarizeCost({ events: events.map(event => ({ event })) } as HarnessRun),
    { currency: "USD", usd: 0.0018, pricedCalls: 1, unpricedCalls: 0 });
});

test("configured token budget stops visibly when usage is unavailable", async () => {
  const events: HostEvent[] = [];
  const runtime = new NativeRuntime({ maxSteps: 1, maxTotalTokens: 10, tools: [],
    async generate() { return { role: "assistant", content: "answer" }; } });
  await assert.rejects(runtime.run("work", event => events.push(event), new AbortController().signal), /did not report usage/);
  const estimate = events.find(event => event.type === "activity" && event.label === "Estimated model token usage");
  assert.ok(estimate?.type === "activity");
  assert.equal(JSON.parse(estimate.detail).method, "utf8-bytes-v1");
});

test("compaction usage consumes the run budget before the next model step", async () => {
  let calls = 0;
  const events: HostEvent[] = [];
  const runtime = new NativeRuntime({ maxSteps: 1, maxTotalTokens: 10, maxContextChars: 3000, tools: [],
    history: [{ role: "system", content: "rules" }, { role: "user", content: "x".repeat(8000) },
      { role: "assistant", content: "old" }, { role: "user", content: "recent" },
      { role: "assistant", content: "recent answer" }, { role: "user", content: "last" }, { role: "assistant", content: "last answer" }],
    async compact(_messages, _signal, onRetry) {
      onRetry?.({ attempt: 2, waitMs: 100, reason: 503 });
      return { summary: "summary", usage: { inputTokens: 8, outputTokens: 2, totalTokens: 10 } };
    },
    async generate() { calls++; return { role: "assistant", content: "answer" }; },
  });
  await assert.rejects(runtime.run("continue", event => events.push(event), new AbortController().signal), /token budget/);
  const start = events.find(event => event.type === "activity" && event.label === "上下文压缩");
  const retry = events.find(event => event.type === "activity" && event.label === "Compaction retry");
  assert.ok(start?.type === "activity" && start.spanId && retry?.type === "activity");
  assert.equal(retry.parentSpanId, start.spanId);
  assert.match(retry.detail ?? "", /HTTP 503/);
  assert.equal(calls, 0);
});
