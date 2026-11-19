/**
 * Run 的协议。
 */

import type { Operation } from "./operation";

/** 一次外部等待。id 由 Run 分配，响应要带回同一个 id。 */
export type RunRequest<Request> = Readonly<{ id: number; value: Request }>;

/** 运行状态。cancelling 表示取消请求已记录，cancelled 表示执行确认停下。 */
export type RunState<Output, Request> =
  | { status: "created" | "running" }
  | { status: "waiting"; request: RunRequest<Request> }
  | { status: "cancelling" | "cancelled"; reason: unknown }
  | { status: "completed"; output: Output }
  | { status: "failed"; error: unknown };

/** 状态名。给判断用的地方一个词，免得各自写字符串。 */
export type RunStatus = RunState<unknown, unknown>["status"];

/**
 * 状态机：每个状态允许到的下一状态，表外一律拒绝。
 */
export const RUN_TRANSITIONS: Record<RunStatus, readonly RunStatus[]> = {
  created: ["running", "cancelled"],
  running: ["waiting", "cancelling", "completed", "failed"],
  waiting: ["running", "cancelling", "completed", "failed"],
  cancelling: ["cancelled"],
  cancelled: [],
  completed: [],
  failed: [],
};

/** 一次状态变化的完整快照。 */
export type RunSnapshot<Input, Output, Request> = Readonly<
  { id: string; input: Input; sequence: number } & RunState<Output, Request>
>;

/** 一次运行产生的记录：状态变化，或一次受控操作的开始与结算。 */
export type RunRecord<Input, Output, Request> =
  | Readonly<{ kind: "state"; state: RunSnapshot<Input, Output, Request> }>
  | Readonly<{ kind: "operation"; operation: Operation }>;

/** 组织方式实现的执行函数。它拿到取消信号、wait，以及记录受控操作的入口。 */
export type RunExecution<Input, Output, Request, Response> = (
  input: Input,
  context: {
    runId: string;
    signal: AbortSignal;
    wait(request: Request): Promise<Response>;
    recordOperation(operation: Operation): Promise<void>;
  },
) => Promise<Output>;
