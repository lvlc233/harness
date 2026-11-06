import { test } from "node:test";
import assert from "node:assert/strict";
import { NativeRuntime } from "../scripts/kernel/runtime";

test("system context refreshes before each model step and is checkpointed", async () => {
  let refreshes = 0, calls = 0, saved = "";
  const snapshots: string[] = [];
  const snapshotEvents: string[] = [];
  const runtime = new NativeRuntime({ maxSteps: 2, tools: [{ name: "read", description: "read", approval: false, parameters: { type: "object" }, async execute() { return "result"; } }],
    async refreshSystem() { return "CURRENT_" + ++refreshes; },
    async preserveOutput(text) { snapshots.push(text); return "snapshot-" + snapshots.length; },
    async checkpoint(messages) { saved = messages[0].content!; },
    async generate(messages) {
      assert.equal(messages[0].content, "CURRENT_" + ++calls);
      if (calls === 1) return { role: "assistant", content: null, tool_calls: [{ id: "c", type: "function", function: { name: "read", arguments: "{}" } }] };
      return { role: "assistant", content: "done" };
    },
  });
  await runtime.run("work", event => {
    if (event.type === "activity" && event.label === "System context snapshot") snapshotEvents.push(event.detail);
  }, new AbortController().signal);
  assert.equal(saved, "CURRENT_2");
  assert.deepEqual(snapshots, ["CURRENT_1", "CURRENT_2"]);
  assert.equal(snapshotEvents.length, 2);
  assert(snapshotEvents[1].includes("snapshot-2"));
});

test("unchanged system text shares one retained snapshot across model steps", async () => {
  let snapshots = 0, steps = 0;
  const runtime = new NativeRuntime({ maxSteps: 2, system: "stable", tools: [{ name: "read", description: "read", approval: false, parameters: { type: "object" }, async execute() { return "result"; } }],
    async preserveOutput() { snapshots++; return "stable-id"; },
    async generate() {
      if (++steps === 1) return { role: "assistant", content: null, tool_calls: [{ id: "c", type: "function", function: { name: "read", arguments: "{}" } }] };
      return { role: "assistant", content: "done" };
    },
  });
  await runtime.run("work", () => {}, new AbortController().signal);
  assert.equal(snapshots, 1);
});

test("optional model input snapshots contain actual messages and declared tools", async () => {
  const snapshots: string[] = [];
  const runtime = new NativeRuntime({ maxSteps: 1, system: "rules", captureModelInput: true, tools: [],
    async preserveOutput(text) { snapshots.push(text); return "snapshot-id"; },
    async generate(messages) { assert.equal(messages.at(-1)?.content, "request"); return { role: "assistant", content: "answer" }; },
  });
  await runtime.run("request", () => {}, new AbortController().signal);
  const input = snapshots.map(text => { try { return JSON.parse(text); } catch { return null; } }).find(value => value?.messages);
  assert(input);
  assert.equal(input.messages.at(-1).content, "request");
  assert.equal(input.tools[0].function.name, "ask_user");
});
