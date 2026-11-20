/**
 * 活动记录：一次操作发生过。
 *
 * 只记时间、结果和标识；payload 不透明，谁写谁解释。
 * 它回答的是"运行里做过什么"，不回答"材料是什么意思"。
 */
export type ActivityKind = "model" | "tool" | "sandbox";

export type ActivityOutcome = "completed" | "failed" | "cancelled";

export type Activity = Readonly<{
  id: string;
  runId: string;
  kind: ActivityKind;
  startedAt: number;
  endedAt?: number;
  outcome?: ActivityOutcome;
  payload?: unknown;
}>;

/** 一条待写入的活动；id 与 runId 由写入端补。 */
export type ActivityDraft = Omit<Activity, "id" | "runId">;

/** 记录一次操作。runId 由 harness 绑好。 */
export type ActivityRecorder = Readonly<{
  record(draft: ActivityDraft): Promise<void>;
}>;
