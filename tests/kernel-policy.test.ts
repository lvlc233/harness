import { test } from "node:test";
import assert from "node:assert/strict";
import { NativeRuntime } from "../scripts/kernel/runtime";

test("denied tool policy bypasses approval and execution and returns an explicit denial", async () => {
  let executions = 0, requests = 0, step = 0;
  const runtime = new NativeRuntime({ maxSteps: 2, toolPolicy: { "*": "deny" }, tools: [{
    name: "change", description: "change", parameters: { type: "object" }, approval: true,
    async execute() { executions++; return "changed"; },
  }], async generate(messages) {
    if (++step === 1) return { role: "assistant", content: null, tool_calls: [{ id: "call", type: "function", function: { name: "change", arguments: "{}" } }] };
    assert.equal(JSON.parse(messages.at(-1)!.content!).error.code, "permission_denied");
    return { role: "assistant", content: "denied" };
  } });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 500);
  try { await runtime.run("change", event => { if (event.type === "request") requests++; }, controller.signal); }
  finally { clearTimeout(timer); }
  assert.equal(executions, 0); assert.equal(requests, 0);
});

test("specific ask policy overrides default deny and identifies the applied rule", async () => {
  let step = 0, executed = 0;
  const runtime = new NativeRuntime({ maxSteps: 2, toolPolicy: { "*": "deny", read: "ask" }, tools: [{
    name: "read", description: "read", parameters: { type: "object" }, approval: false,
    async execute() { executed++; return "result"; },
  }], async generate() {
    if (++step === 1) return { role: "assistant", content: null, tool_calls: [{ id: "call", type: "function", function: { name: "read", arguments: "{}" } }] };
    return { role: "assistant", content: "done" };
  } });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1000);
  try {
    await runtime.run("read", event => {
      if (event.type === "request" && event.request.kind === "approval") {
        assert.match(event.request.description, /read.*ask/);
        void runtime.respond(event.request.id, { decision: "allow-once" });
      }
    }, controller.signal);
  } finally { clearTimeout(timer); }
  assert.equal(executed, 1);
});

test("plan mode blocks mutation even when the tool does not request approval", async () => {
  let step = 0, executed = false;
  const runtime = new NativeRuntime({ mode: "plan", maxSteps: 2, tools: [{ name: "write", description: "write", approval: false, parameters: { type: "object" },
    async execute() { executed = true; return "changed"; },
  }], async generate(messages) {
    if (++step === 1) return { role: "assistant", content: null, tool_calls: [{ id: "c", type: "function", function: { name: "write", arguments: "{}" } }] };
    assert.equal(JSON.parse(messages.at(-1)!.content!).error.code, "permission_denied");
    return { role: "assistant", content: "plan" };
  } });
  await runtime.run("plan", () => {}, new AbortController().signal);
  assert.equal(executed, false);
});
