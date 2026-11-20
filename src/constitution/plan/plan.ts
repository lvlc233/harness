export type PlanStatus = "pending" | "in_progress" | "completed";

export type PlanStep = Readonly<{
  step: string;
  status: PlanStatus;
}>;

/** 保存调用方拥有的计划。每次替换生成独立快照，便于上层保留此前的进度。 */
export class Plan {
  private steps: readonly PlanStep[] = Object.freeze([]);

  read(): readonly PlanStep[] {
    return this.steps;
  }

  replace(steps: readonly PlanStep[]): readonly PlanStep[] {
    // 整份计划通过校验之后才替换，避免失败时留下部分更新。
    const next = Array.from(steps, ({ step, status }) => {
      if (typeof step !== "string" || !step.trim()) {
        throw new TypeError("A plan step requires a description");
      }
      if (status !== "pending" && status !== "in_progress" && status !== "completed") {
        throw new TypeError("Invalid plan step status");
      }
      return Object.freeze({ step, status });
    });
    this.steps = Object.freeze(next);
    return this.steps;
  }
}
