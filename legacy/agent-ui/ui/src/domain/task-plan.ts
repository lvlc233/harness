import type { RunMessage } from "./harness";

export type Step = {
  step: string;
  status: "pending" | "in_progress" | "completed";
};
export type Plan = { version: number; steps: Step[]; explanation?: string };

export function projectPlan(history: RunMessage[] = []): Plan {
  let plan: Plan = { version: 0, steps: [] };
  const calls = new Map<string, string>();
  for (const message of history) {
    for (const call of message.tool_calls ?? [])
      calls.set(call.id, call.function.name);
    if (
      message.role !== "tool" ||
      calls.get(message.tool_call_id ?? "") !== "update_plan"
    )
      continue;
    try {
      const value = JSON.parse(message.content ?? "null");
      if (validPlan(value?.plan)) plan = value.plan;
    } catch {
      /* Interrupted or failed tool results do not update the projection. */
    }
  }
  return plan;
}

export function validPlan(value: any): value is Plan {
  return (
    !!value &&
    Number.isSafeInteger(value.version) &&
    value.version >= 0 &&
    (value.explanation === undefined ||
      (typeof value.explanation === "string" &&
        value.explanation.length <= 2000)) &&
    Array.isArray(value.steps) &&
    value.steps.length <= 50 &&
    value.steps.every(
      (item: any) =>
        item &&
        typeof item.step === "string" &&
        !!item.step.trim() &&
        item.step.length <= 500 &&
        ["pending", "in_progress", "completed"].includes(item.status),
    ) &&
    new Set(value.steps.map((item: Step) => item.step.trim())).size ===
      value.steps.length &&
    value.steps.filter((item: Step) => item.status === "in_progress").length <=
      1 &&
    JSON.stringify(value).length <= 20000
  );
}
