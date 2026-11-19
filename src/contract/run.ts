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

/** 状态名。给判断用的地方一个词，免得各自写字符串。 */
export type RunStatus = RunState<unknown, unknown>["status"];

/**
 * 状态机：每个状态允许到的下一状态，表外一律拒绝。
 *
 * waiting 能直接到终局，是因为执行方可能不等响应就退出；
 * 那时 Run 在结束时关闭请求，把这次执行判为未完成。
 *
 * 这是协议，不是实现：谁能到谁属于规则，谁来检查属于内核。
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

/** 一次状态变化的完整快照。sequence 从 0 开始，等于此前已有多少条记录。 */
export type RunSnapshot<Input, Output, Request> = Readonly<
  { id: string; input: Input; sequence: number } & RunState<Output, Request>
>;

/** 组织方式实现的执行函数。它只拿到输入、取消信号和 wait。 */
export type RunExecution<Input, Output, Request, Response> = (
  input: Input,
  context: { signal: AbortSignal; wait(request: Request): Promise<Response> },
) => Promise<Output>;
