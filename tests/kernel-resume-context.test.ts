import { test } from "node:test";
import assert from "node:assert/strict";
import { NativeRuntime, type KernelMessage } from "../scripts/kernel/runtime";
import { auditTranscript } from "../src/domain/run-audit";

test("continuation omits orphaned and duplicate tool results from model context", async () => {
  const history: KernelMessage[] = [
    { role: "user", content: "previous" },
    { role: "assistant", content: "", tool_calls: ["done", "unknown"].map(id => ({
      id, type: "function", function: { name: "write", arguments: "{}" },
    })) },
    { role: "tool", tool_call_id: "orphan", content: "unmatched" },
    { role: "tool", tool_call_id: "done", content: "actual result" },
    { role: "tool", tool_call_id: "done", content: "duplicate result" },
  ];
  const original = structuredClone(history);
  let looked = false;
  const runtime = new NativeRuntime({
    maxSteps: 1,
    history,
    tools: [{ name: "write", description: "write", parameters: {}, approval: false,
      execute: async () => { assert.fail("continuation executed a previous tool call"); } }],
    async generate(messages) {
      looked = true;
      const tail = messages.slice(-4);
      assert.deepEqual(tail.map(message => message.role), ["assistant", "tool", "tool", "user"]);
      assert.deepEqual(tail[1], history[3]);
      assert.equal(tail[2].tool_call_id, "unknown");
      assert.match(tail[2].content ?? "", /outcome of this operation is unknown/);
      return { role: "assistant", content: "continued" };
    },
  });
  await runtime.run("continue", () => {}, AbortSignal.timeout(5000));
  assert.ok(looked);
  assert.deepEqual(history, original);
  assert.deepEqual(auditTranscript(history).issues, [
    { messageIndex: 2, code: "orphan_tool_result" },
    { messageIndex: 4, code: "orphan_tool_result" },
  ]);
});

test("continuation refreshes system instructions while retaining historical tool results", async () => {
  const runtime = new NativeRuntime({
    system: "CURRENT_PROJECT_RULES", maxSteps: 1, tools: [],
    history: [{ role: "system", content: "STALE_PROJECT_RULES" }, { role: "user", content: "previous" }, { role: "assistant", content: "previous answer" }],
    async generate(messages) {
      assert.equal(messages[0].content, "CURRENT_PROJECT_RULES");
      assert.equal(messages[1].content, "previous");
      return { role: "assistant", content: "continued" };
    },
  });
  await runtime.run("continue", () => {}, new AbortController().signal);
});

test("explicit execution continuation states the current host mode above historical plan text", async () => {
  const runtime = new NativeRuntime({ system: "current rules", mode: "execute", maxSteps: 1, tools: [],
    history: [{ role: "system", content: "old rules" }, { role: "user", content: "Host mode: plan" }],
    async generate(messages) {
      assert.match(messages[0].content!, /Current host mode: execute/);
      return { role: "assistant", content: "ready" };
    },
  });
  await runtime.run("implement approved plan", () => {}, new AbortController().signal);
});
