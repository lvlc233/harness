import { test } from "node:test";
import assert from "node:assert/strict";
import { NativeRuntime } from "../scripts/kernel/runtime";

test("a failed command cannot be repeated through another terminal tool or timeout", async () => {
  const executed: string[] = [];
  let step = 0;
  const tool = (name: string) => ({
    name, description: "fixture", approval: false, sideEffect: true,
    parameters: { type: "object" },
    async execute(input: Record<string, unknown>) {
      const command = String(input.command);
      executed.push(command);
      if (command === "mutate") throw new Error("Outcome unknown");
      return "alternative completed";
    },
  });
  const runtime = new NativeRuntime({
    maxSteps: 4,
    tools: [tool("terminal"), tool("start_job")],
    async generate(messages) {
      if (step === 3) {
        assert.deepEqual(messages.filter(message => message.role === "tool").map(message =>
          message.content?.startsWith("{") ? JSON.parse(message.content).error.code : message.content),
        ["tool_execution_failed", "duplicate_failed_action", "alternative completed"]);
        return { role: "assistant", content: "Used another approach" };
      }
      const call = [
        { name: "terminal", arguments: '{"command":"mutate","timeout_ms":1000}' },
        { name: "start_job", arguments: '{"timeout_ms":2000,"command":"mutate"}' },
        { name: "terminal", arguments: '{"command":"inspect"}' },
      ][step++];
      return { role: "assistant", content: "", tool_calls: [{ id: "tool-" + step, type: "function", function: call }] };
    },
  });
  await runtime.run("test", () => {}, new AbortController().signal);
  assert.deepEqual(executed, ["mutate", "inspect"]);
});

test("long execution errors remain valid bounded JSON and preserve error identity", async () => {
  let round = 0;
  let retained = "";
  const runtime = new NativeRuntime({
    async preserveOutput(text) {
      retained = text;
      return "retained-error";
    },
    maxSteps: 2,
    tools: [
      {
        name: "fail",
        description: "Fail",
        parameters: { type: "object" },
        approval: false,
        async execute() {
          throw new Error('"\\\n'.repeat(30000));
        },
      },
    ],
    async generate(messages) {
      if (++round === 1)
        return {
          role: "assistant",
          content: "",
          tool_calls: [
            {
              id: "failure",
              type: "function",
              function: { name: "fail", arguments: "{}" },
            },
          ],
        };
      const raw = messages.at(-1)!.content!;
      assert(raw.length < 24000);
      const result = JSON.parse(raw);
      assert.equal(result.error.code, "tool_execution_failed");
      assert.equal(result.error.messageTruncated, true);
      assert.equal(result.error.outputId, "retained-error");
      assert.equal(result.error.nextOffset, 2000);
      assert.equal(retained, '"\\\n'.repeat(30000));
      return { role: "assistant", content: "Recovered" };
    },
  });
  await runtime.run("test", () => {}, new AbortController().signal);
});

test("invalid calls return structured recovery information without approval or execution", async () => {
  let executed = 0,
    requests = 0,
    rounds = 0;
  const runtime = new NativeRuntime({
    maxSteps: 2,
    tools: [
      {
        name: "example",
        description: "Example",
        approval: true,
        parameters: {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
          additionalProperties: false,
        },
        async execute() {
          executed++;
          return "unexpected";
        },
      },
    ],
    async generate(messages) {
      if (++rounds === 1)
        return {
          role: "assistant",
          content: "",
          tool_calls: [
            {
              id: "unknown",
              type: "function",
              function: { name: "missing", arguments: "{}" },
            },
            {
              id: "json",
              type: "function",
              function: { name: "example", arguments: "{" },
            },
            {
              id: "schema",
              type: "function",
              function: { name: "example", arguments: '{"path":123}' },
            },
          ],
        };
      const results = messages
        .filter((m) => m.role === "tool")
        .map((m) => JSON.parse(m.content!));
      assert.deepEqual(
        results.map((r) => r.error.code),
        ["unknown_tool", "invalid_arguments", "invalid_arguments"],
      );
      for (const result of results)
        assert.deepEqual(result.error.availableTools, ["example", "ask_user"]);
      return { role: "assistant", content: "Recovered" };
    },
  });
  await runtime.run(
    "test",
    (e) => {
      if (e.type === "request") requests++;
    },
    new AbortController().signal,
  );
  assert.equal(executed, 0);
  assert.equal(requests, 0);
  assert.equal(rounds, 2);
});
