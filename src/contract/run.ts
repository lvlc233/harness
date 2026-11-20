/**
 * Run 的协议。
 */

/** 一次外部等待。id 由 Run 分配，响应要带回同一个 id。 */
export type RunRequest<Request> = Readonly<{ id: number; value: Request }>;

/** 运行状态。cancelling 表示取消请求已记录，cancelled 表示执行确认停下。 */
export type RunState<Output, Request> =
  | { status: "created" | "running" }
  | { status: "waiting"; request: RunRequest<Request> }
  | { status: "cancelling" | "cancelled"; reason: unknown }
  | { status: "completed"; output: Output }
  | { status: "failed"; error: unknown };

/** 状态名。 */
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

/** 一次状态变化的完整快照。parent 是发起这次运行的运行，organization 是组织方式，scope 是材料所在的作用域。 */
export type RunSnapshot<Input, Output, Request> = Readonly<
  { id: string; input: Input; sequence: number; parent?: string; organization?: string; scope?: string } & RunState<Output, Request>
>;

/**
 * 组织方式实现的执行函数。
 */
export type RunExecution<Input, Output, Request, Response> = (
  input: Input,
  control: { signal: AbortSignal; wait(request: Request): Promise<Response> },
) => Promise<Output>;
