import { test } from "node:test";
import assert from "node:assert/strict";
import { planTools } from "../scripts/kernel/plan";
import { NativeRuntime, type KernelMessage } from "../scripts/kernel/runtime";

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
