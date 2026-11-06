import { test } from "node:test";
import assert from "node:assert/strict";
import { NativeRuntime } from "../scripts/kernel/runtime";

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
