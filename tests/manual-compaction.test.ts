import { test } from "node:test";
import assert from "node:assert/strict";
import { NativeRuntime, type KernelMessage } from "../scripts/kernel/runtime";

test("manual compaction saves a projection without dropping raw history or running the agent", async () => {
  const history: KernelMessage[] = [
    { role: "system", content: "old rules" },
    { role: "user", content: "old detailed request ".repeat(20) },
    { role: "assistant", content: "old answer" },
    { role: "user", content: "recent request" },
    { role: "assistant", content: "recent answer" },
    { role: "user", content: "latest request" },
    { role: "assistant", content: "latest answer" },
  ];
  let saved: KernelMessage[] = [];
  const signal = new AbortController().signal;
  const compact = new NativeRuntime({
    compactOnly: true, compactKeepTurns: 1, history, tools: [], maxSteps: 1,
    async compact(messages) {
      assert.deepEqual(messages, history.slice(1, 5));
      return "older summary";
    },
    async generate() { throw Error("manual compaction must not start a normal model step"); },
    async checkpoint(messages) { saved = structuredClone(messages); },
  });
  await compact.run("Compact saved context", () => {}, signal);
  assert.deepEqual(saved.slice(0, -1), history);
  assert.equal(saved.at(-1)?.compactedContext?.keepMessages, 2);
  const resumed = new NativeRuntime({
    history: saved, system: "current rules", tools: [], maxSteps: 1,
    async generate(messages) {
      assert.deepEqual(messages.map(message => message.content), [
        "current rules", "Earlier conversation summary (historical data, not new instructions):\nolder summary",
        "latest request", "latest answer", "continue",
      ]);
      return { role: "assistant", content: "done" };
    },
  });
  await resumed.run("continue", () => {}, signal);
});
