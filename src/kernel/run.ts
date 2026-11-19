import type { RunExecution, RunRequest, RunSnapshot, RunState } from "../contract/run";

/**
 * 存储接口
 */
export type RunJournal<Input, Output, Request> = Readonly<{
  /** 写入一条状态。抛错表示没写进去，调用方必须停下，不能当作成功继续跑。 */
  append(record: RunSnapshot<Input, Output, Request>): Promise<void>;
  /**
   * 读回一份历史，只有三种结果：
   * 找到返回快照数组（sequence 从 0 连续）；不存在返回 undefined；
   * 读取失败或记录损坏抛错——不能退化成 undefined，否则会被当成"从没跑过"，事实就丢了。
   */
  load(id: string): Promise<readonly RunSnapshot<Input, Output, Request>[] | undefined>;
}>;

/** 状态变化的观察者。previous 是变化前那一条，第一条记录时为 undefined。 */
export type RunListener<Input, Output, Request> = (
  record: RunSnapshot<Input, Output, Request>,
  previous: RunSnapshot<Input, Output, Request> | undefined,
) => void;

/**
 * 一次运行。
 *
 * 它是内核：只负责这次执行的存在、状态、等待、取消和结局，不执行任何工作。
 * 工作由构造时传进来的执行函数完成，那个函数没有任何改状态的能力。
 *
 * 三条不变量：
 * 1. 状态只能经由 transition 前进，且每条都先落盘再对外可见；
 * 2. 取消是请求——记录的是 cancelling，不是 cancelled；
 * 3. 结局由执行结果决定，调用方无法伪造 completed。
 */
export class Run<Input, Output, Request = unknown, Response = unknown> {
  private readonly controller = new AbortController();
  private readonly history: RunSnapshot<Input, Output, Request>[] = [];
  private readonly listeners = new Set<RunListener<Input, Output, Request>>();
  /** 等待编号独立于状态序列，否则中间多记几条状态就会让响应对不上号。 */
  private nextRequestId = 0;
  private pending?: {
    id: number;
    resolve(response: Response): void;
    reject(reason: unknown): void;
  };

  private constructor(
    readonly id: string,
    readonly input: Input,
    private readonly journal?: RunJournal<Input, Output, Request>,
  ) {}

  /**
   * 建立一次运行，并把 created 状态落盘。
   *
   * 创建也走异步入口，因为"存在"本身就是一条要落盘的事实：
   * 构造函数无法等待写入，用它建出来的 Run 会有一个不可见的空窗。
   */
  static async begin<Input, Output, Request, Response>(
    id: string,
    input: Input,
    journal?: RunJournal<Input, Output, Request>,
  ): Promise<Run<Input, Output, Request, Response>> {
    const run = new Run<Input, Output, Request, Response>(id, input, journal);
    await run.transition({ status: "created" });
    return run;
  }

  /** 最新一条状态。任何时刻都非空，因为创建时已经记了 created。 */
  get snapshot(): RunSnapshot<Input, Output, Request> {
    return this.history[this.history.length - 1]!;
  }

  /** 完整状态序列。返回副本，外部改不到内部历史。 */
  get snapshots(): readonly RunSnapshot<Input, Output, Request>[] {
    return this.history.slice();
  }

  /** 订阅状态变化，返回退订函数。 */
  subscribe(listener: RunListener<Input, Output, Request>): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * 执行一次工作。
   *
   * 执行函数只拿到输入、取消信号和 wait，拿不到改状态的能力。
   * 它抛错就是 failed，正常返回就是 completed；abort 之后一律以 cancelled 收敛。
   */
  async start(
    execute: RunExecution<Input, Output, Request, Response>,
  ): Promise<RunSnapshot<Input, Output, Request>> {
    if (this.snapshot.status !== "created") throw new Error("Run has already started or ended");
    await this.transition({ status: "running" });
    const { signal } = this.controller;
    let outcome: RunState<Output, Request>;
    try {
      const output = await execute(this.input, {
        signal,
        wait: request => this.wait(request),
      });
      outcome = { status: "completed", output };
    } catch (error) {
      outcome = { status: "failed", error };
    }
    if (this.pending) {
      // 执行方自己退出了，却留下一个没人等的请求：这不能算完成。
      const error = new Error("Run exited with an unanswered request");
      this.pending.reject(error);
      this.pending = undefined;
      if (outcome.status === "completed") outcome = { status: "failed", error };
    }
    return this.transition(signal.aborted ? { status: "cancelled", reason: signal.reason } : outcome);
  }

  /**
   * 交回一次等待的响应。
   *
   * 必须带对 id：迟到的响应只能被丢弃，不能解除当前这个等待。
   * 返回 false 表示 id 不匹配或当前没有等待。
   */
  async respond(id: number, response: Response): Promise<boolean> {
    const state = this.snapshot;
    if (state.status !== "waiting" || state.request.id !== id || !this.pending) return false;
    const pending = this.pending;
    // 先记 running 再放行执行，观察者才看得到"等待已解除"这件事。
    await this.transition({ status: "running" });
    this.pending = undefined;
    pending.resolve(response);
    return true;
  }

  /**
   * 请求取消。
   *
   * 还没开始就直接结束为 cancelled；正在跑就只记 cancelling 并通知执行停止。
   * 真正的 cancelled 由 start 在收尾时记——取消是否生效，以执行实际停下为准。
   */
  async cancel(reason: unknown = new Error("Run cancelled")): Promise<boolean> {
    const { status } = this.snapshot;
    if (status !== "created" && status !== "running" && status !== "waiting") return false;
    await this.transition(status === "created" ? { status: "cancelled", reason } : { status: "cancelling", reason });
    const pending = this.pending;
    this.pending = undefined;
    this.controller.abort(reason);
    pending?.reject(reason);
    return true;
  }

  /**
   * 打开一次等待。
   *
   * 只在 running 时允许：其它状态下"等人"没有意义，说明组织方式搞错了顺序。
   */
  private async wait(value: Request): Promise<Response> {
    this.controller.signal.throwIfAborted();
    if (this.snapshot.status !== "running") throw new Error("Run cannot open a request in its current state");
    const request: RunRequest<Request> = Object.freeze({ id: this.nextRequestId++, value });
    const response = new Promise<Response>((resolve, reject) => {
      this.pending = { id: request.id, resolve, reject };
    });
    // 执行方可能不 await 这个 promise 就退出，Run 会在结束时统一关闭它。
    void response.catch(() => {});
    await this.transition({ status: "waiting", request });
    return response;
  }

  /**
   * 唯一的写历史入口。
   *
   * 先写 journal，再进内存，再通知观察者：外面看到的每一条都已经落盘。
   * 落盘失败时不推进状态，异常交给调用方，不制造"内存里有、盘上没有"的记录。
   */
  private async transition(state: RunState<Output, Request>): Promise<RunSnapshot<Input, Output, Request>> {
    const record = Object.freeze({
      id: this.id,
      input: this.input,
      sequence: this.history.length,
      ...state,
    }) as RunSnapshot<Input, Output, Request>;
    await this.journal?.append(record);
    const previous = this.history[this.history.length - 1];
    this.history.push(record);
    for (const listener of this.listeners) listener(record, previous);
    return record;
  }
}
