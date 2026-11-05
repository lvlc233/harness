import type { KernelTool, KernelMessage } from "./runtime";
import { projectPlan, validPlan } from "../../src/domain/task-plan";

export function planTools(history: KernelMessage[] = []): KernelTool[] {
  let plan = projectPlan(history);
  return [
    {
      name: "get_plan",
      description:
        "Read the current task plan restored from successful transcript results.",
      approval: false,
      parameters: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      async execute(_input, signal) {
        signal.throwIfAborted();
        return JSON.stringify({ plan });
      },
    },
    {
      name: "update_plan",
      description:
        "Replace the task plan with explicit step statuses. Supply the version returned by get_plan to prevent stale updates. At most one step may be in progress. Planning does not prove execution.",
      approval: false,
      parameters: {
        type: "object",
        properties: {
          expectedVersion: { type: "integer", minimum: 0 },
          explanation: { type: "string", maxLength: 2000 },
          steps: {
            type: "array",
            maxItems: 50,
            items: {
              type: "object",
              properties: {
                step: { type: "string", minLength: 1, maxLength: 500 },
                status: { enum: ["pending", "in_progress", "completed"] },
              },
              required: ["step", "status"],
              additionalProperties: false,
            },
          },
        },
        required: ["expectedVersion", "steps"],
        additionalProperties: false,
      },
      async execute(input, signal) {
        signal.throwIfAborted();
        if (input.expectedVersion !== plan.version)
          throw new Error("Stale plan version; call get_plan before updating");
        const next = {
          version: plan.version + 1,
          steps: input.steps,
          ...(input.explanation === undefined
            ? {}
            : { explanation: input.explanation }),
        };
        if (!validPlan(next))
          throw new Error(
            "Invalid plan: bounded unique steps, at most one in_progress step, and JSON under 20000 characters required",
          );
        plan = structuredClone(next);
        return JSON.stringify({ plan });
      },
    },
  ];
}
