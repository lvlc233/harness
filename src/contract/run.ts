/**
 * Run 的对外协议。
 *
 * 这里只描述"一次运行长什么样"：它有哪些状态、外部怎么等待它、执行函数长什么形状。
 * 怎么实现、怎么落盘都在 kernel；怎么组织一次工作（模型循环、流水线）在 loops。
 */

/** 一次外部等待。id 由 Run 分配，响应必须带着同一个 id 交回，防止迟到响应解除错误的等待。 */
export type RunRequest<Request> = Readonly<{ id: number; value: Request }>;

/**
 * 运行的状态。
 *
 * 取消是请求，不是立即生效：`cancelling` 表示"已请求停止、执行尚未确认停止"。
 * 结局只描述这次执行怎么结束，不描述业务是否达成——业务结果看 Output。
 */
export type RunState<Output, Request> =
  | { status: "created" | "running" }
  | { status: "waiting"; request: RunRequest<Request> }
  | { status: "cancelling" | "cancelled"; reason: unknown }
  | { status: "completed"; output: Output }
  | { status: "failed"; error: unknown };

/**
 * 一次状态变化的完整记录。
 *
 * 每条都是完整快照而不是增量：落盘时不必理解前一条，读历史时直接得到当时的状态。
 * sequence 从 0 开始，等于它之前已有多少条记录。
 */
export type RunSnapshot<Input, Output, Request> = Readonly<
  { id: string; input: Input; sequence: number } & RunState<Output, Request>
>;

/**
 * 组织方式要实现的执行函数。
 *
 * 它只做一件事：把输入跑成输出。状态、取消、等待的记账全在 kernel，它不能自己改状态。
 * `wait` 供它向外部要一次响应（审批、补充信息），调用后会进入 waiting。
 */
export type RunExecution<Input, Output, Request, Response> = (
  input: Input,
  context: { signal: AbortSignal; wait(request: Request): Promise<Response> },
) => Promise<Output>;
