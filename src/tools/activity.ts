/**
 * 把一次操作包成活动记录：开始、结果、耗时。
 *
 * 失败也记一条，然后把错误抛回去——记录不改变操作的结局。
 */
import type { ActivityKind, ActivityRecorder } from "../contract/activity";

export async function recordOperation<Result>(
  recorder: ActivityRecorder | undefined,
  kind: ActivityKind,
  operation: () => Promise<Result>,
  payload?: (result: Result | undefined, error: unknown) => unknown,
): Promise<Result> {
  if (!recorder) return operation();
  const startedAt = Date.now();
  try {
    const result = await operation();
    await recorder.record({
      kind,
      startedAt,
      endedAt: Date.now(),
      outcome: "completed",
      ...(payload ? { payload: payload(result, undefined) } : {}),
    });
    return result;
  } catch (error) {
    await recorder.record({
      kind,
      startedAt,
      endedAt: Date.now(),
      outcome: "failed",
      ...(payload ? { payload: payload(undefined, error) } : {}),
    });
    throw error;
  }
}
