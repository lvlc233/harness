/**
 * Run 的协议。
 *
 * 负责：运行有哪些状态、外部怎么等待、执行函数长什么形状。
 * 不负责：实现与落盘（kernel），一次工作怎么组织（loops）。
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

/** 一次状态变化的完整快照。sequence 从 0 开始，等于此前已有多少条记录。 */
export type RunSnapshot<Input, Output, Request> = Readonly<
  { id: string; input: Input; sequence: number } & RunState<Output, Request>
>;

/** 组织方式实现的执行函数。它只拿到输入、取消信号和 wait。 */
export type RunExecution<Input, Output, Request, Response> = (
  input: Input,
  context: { signal: AbortSignal; wait(request: Request): Promise<Response> },
) => Promise<Output>;
