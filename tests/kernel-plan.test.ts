import { test } from "node:test";
import assert from "node:assert/strict";
import { planTools } from "../scripts/kernel/plan";
import { NativeRuntime, type KernelMessage } from "../scripts/kernel/runtime";

test("model tool projection follows plan and policy while denied guesses remain blocked", async () => {
  for (const mode of ["plan", "execute"] as const) {
    let sideEffects = 0;
    let rounds = 0;
    const errors: string[] = [];
    const runtime = new NativeRuntime({
      mode, maxSteps: 2, allowQuestions: false,
      toolPolicy: { "*": "deny", read: "ask", write: "ask" },
      tools: ["read", "write", "search"].map(name => ({
        name, description: name, parameters: { type: "object" }, approval: false,
        async execute() { sideEffects++; return "executed"; },
      })),
      async generate(_messages, tools) {
        assert.deepEqual(tools.map(tool => tool.name), mode === "plan" ? ["read"] : ["read", "write"]);
        if (rounds++ === 0) return { role: "assistant", content: "", tool_calls: [{
          id: "guessed", type: "function", function: { name: mode === "plan" ? "write" : "search", arguments: "{}" },
        }] };
        return { role: "assistant", content: "denied as expected" };
      },
    });
    await runtime.run("inspect", event => {
      if (event.type === "activity" && event.errorCode) errors.push(event.errorCode);
    }, AbortSignal.timeout(5000));
    assert.equal(rounds, 2);
    assert.deepEqual(errors, ["permission_denied"]);
    assert.equal(sideEffects, 0);
  }
});

test("plan updates survive transcript restore, reject stale versions and do not invent completed work", async () => {
  let history: KernelMessage[] = [],
    round = 0;
  const signal = new AbortController().signal;
  const steps = Array.from({ length: 30 }, (_, index) => ({
    step: `Inspect actual file ${index}: ` + "x".repeat(450),
    status: index === 0 ? "in_progress" : "pending",
  }));
  const runtime = new NativeRuntime({
    maxSteps: 2,
    tools: planTools(),
    async checkpoint(messages) {
      history = structuredClone(messages);
    },
    async generate() {
      if (++round === 1)
        return {
          role: "assistant",
          content: "",
          tool_calls: [
            {
              id: "p1",
              type: "function",
              function: {
                name: "update_plan",
                arguments: JSON.stringify({ expectedVersion: 0, steps }),
              },
            },
          ],
        };
      return { role: "assistant", content: "Plan recorded" };
    },
  });
  await runtime.run("test", () => {}, signal);
  const restored = planTools(history);
  const get = restored.find((t) => t.name === "get_plan")!;
  const update = restored.find((t) => t.name === "update_plan")!;
  assert.deepEqual(JSON.parse(await get.execute({}, signal)).plan, {
    version: 1,
    steps,
  });
  await assert.rejects(
    update.execute({ expectedVersion: 0, steps: [] }, signal),
    /Stale/,
  );
  await assert.rejects(
    update.execute(
      {
        expectedVersion: 1,
        steps: [...steps, { step: "Second", status: "in_progress" }],
      },
      signal,
    ),
    /Invalid/,
  );
  await assert.rejects(
    update.execute({ expectedVersion: 1, steps: [...steps, ...steps] }, signal),
    /Invalid/,
  );
  assert.equal(JSON.parse(await get.execute({}, signal)).plan.version, 1);
  await assert.rejects(
    update.execute(
      {
        expectedVersion: 1,
        steps: Array.from({ length: 50 }, (_, i) => ({
          step: String(i) + "x".repeat(490),
          status: "pending",
        })),
      },
      signal,
    ),
    /Invalid/,
  );
  const interrupted = history.filter((m) => m.role !== "tool");
  assert.equal(
    JSON.parse(await planTools(interrupted)[0].execute({}, signal)).plan
      .version,
    0,
  );
  await assert.rejects(get.execute({}, AbortSignal.abort()));
});
