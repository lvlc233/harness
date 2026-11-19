/**
 * 工具调用的操作记录。
 *
 * 负责：每次调用前后各写一条，把"开始过"和"结算了"分开。
 * 不负责：判断这次调用该不该发生——那是权限与策略的事。
 */
import { randomUUID } from "node:crypto";
import type { Operation, OperationLog } from "../contract/operation";
import type { ToolExecutor } from "../contract/tool";

/** 调度层用 `{ error }` 表示这次调用没有生效，例如参数不合法或未获授权。 */
function reportedError(value: unknown): boolean {
  return typeof value === "object" && value !== null && typeof (value as { error?: unknown }).error === "string";
}

/**
 * 生成一个装饰器，包住工具执行器。
 *
 * 执行被中断时记 unknown：进程停下不代表副作用没发生。
 * 返回带 error 的结果记 error：调用完成了，但这件事没有生效。
 */
export function observeTools(log: OperationLog, runId: string) {
  return (execute: ToolExecutor): ToolExecutor => async (call, signal) => {
    const operation: Operation = {
      id: randomUUID(),
      runId,
      kind: "tool",
      name: call.name,
      input: call.input,
      startedAt: Date.now(),
    };
    await log.append(operation);
    try {
      const value = await execute(call, signal);
      await log.append({ ...operation, outcome: reportedError(value) ? "error" : "ok", endedAt: Date.now() });
      return value;
    } catch (error) {
      await log.append({ ...operation, outcome: signal.aborted ? "unknown" : "error", endedAt: Date.now() });
      throw error;
    }
  };
}
