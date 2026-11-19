export type PlanStatus = "pending" | "in_progress" | "completed";

export type PlanStep = Readonly<{
  step: string;
  status: PlanStatus;
}>;

export class Plan {
  private steps: readonly PlanStep[] = Object.freeze([]);

  read(): readonly PlanStep[] {
    return this.steps;
  }

  replace(steps: readonly PlanStep[]): readonly PlanStep[] {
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
