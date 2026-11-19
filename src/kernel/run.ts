/**
 * Run 的状态机。
 *
 * 负责：状态迁移、等待、取消，以及每条状态的落盘与发布。
 * 不负责：执行工作本身
 */
import type { RunExecution, RunRequest, RunSnapshot, RunState } from "../contract/run";

/**
 * 运行状态的写入端。Run 只依赖它，且必须传。
 *
 * 分片、批量合并、写前加锁都在实现方；合并可以跨运行，但不能推迟到发布之后。
 */
export type RunSink<Input, Output, Request> = Readonly<{
  /** 写入一条状态；抛错表示没写进去。 */
  append(record: RunSnapshot<Input, Output, Request>): Promise<void>;
}>;

/**
 * 运行历史的读取端。Run 不使用它：读回历史是恢复与回查的事。
 *
 * 在哪里读、按什么分片，由调用方（将来的 RunStore）决定。
 */
export type RunHistory<Input, Output, Request> = Readonly<{
  /** 不存在返回 undefined，读取失败或记录损坏抛错。 */
  load(id: string): Promise<readonly RunSnapshot<Input, Output, Request>[] | undefined>;
}>;

/** 状态变化的观察者。 */
export type RunListener<Input, Output, Request> = (
  record: RunSnapshot<Input, Output, Request>,
  previous: RunSnapshot<Input, Output, Request> | undefined,
) => void;

/** 一次运行；状态集合见 `RunState`。 */
export class Run<Input, Output, Request = unknown, Response = unknown> {
  private readonly controller = new AbortController();
  private readonly history: RunSnapshot<Input, Output, Request>[] = [];
  private readonly listeners = new Set<RunListener<Input, Output, Request>>();
  /** 等待编号 */
  private nextRequestId = 0;
  private pending?: {
    id: number;
    resolve(response: Response): void;
    reject(reason: unknown): void;
  };

  private constructor(
    readonly id: string,
    readonly input: Input,
    private readonly sink: RunSink<Input, Output, Request>,
  ) {}

  /** 建立一次运行并写入 created。构造函数等不了写入，所以创建走这里。 */
  static async begin<Input, Output, Request, Response>(
    id: string,
    input: Input,
    sink: RunSink<Input, Output, Request>,
  ): Promise<Run<Input, Output, Request, Response>> {
    const run = new Run<Input, Output, Request, Response>(id, input, sink);
    await run.transition({ status: "created" });
    return run;
  }

  /** 最新一条状态。 */
  get snapshot(): RunSnapshot<Input, Output, Request> {
    return this.history[this.history.length - 1]!;
  }

  /** 状态序列的副本。 */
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
   * 执行函数返回即 completed，抛错即 failed；abort 之后收敛为 cancelled。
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
      // 执行结束了却留下没人等的请求，不能算完成。
      const error = new Error("Run exited with an unanswered request");
      this.pending.reject(error);
      this.pending = undefined;
      if (outcome.status === "completed") outcome = { status: "failed", error };
    }
    return this.transition(signal.aborted ? { status: "cancelled", reason: signal.reason } : outcome);
  }

  /** 交回等待的响应。id 不匹配返回 false，迟到的响应不会解除当前等待。 */
  async respond(id: number, response: Response): Promise<boolean> {
    const state = this.snapshot;
    if (state.status !== "waiting" || state.request.id !== id || !this.pending) return false;
    const pending = this.pending;
    // 先记 running 再放行，观察者才看得到等待已解除。
    await this.transition({ status: "running" });
    this.pending = undefined;
    pending.resolve(response);
    return true;
  }

  /** 请求取消。未开始时直接结束为 cancelled，其余只记 cancelling。 */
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

  /** 打开一次等待。只在 running 时允许。 */
  private async wait(value: Request): Promise<Response> {
    this.controller.signal.throwIfAborted();
    if (this.snapshot.status !== "running") throw new Error("Run cannot open a request in its current state");
    const request: RunRequest<Request> = Object.freeze({ id: this.nextRequestId++, value });
    const response = new Promise<Response>((resolve, reject) => {
      this.pending = { id: request.id, resolve, reject };
    });
    // 执行方可能不 await 它就退出，Run 在结束时统一关闭。
    void response.catch(() => {});
    await this.transition({ status: "waiting", request });
    return response;
  }

  /** 唯一的写历史入口：先写入，再进内存，再通知观察者。 */
  private async transition(state: RunState<Output, Request>): Promise<RunSnapshot<Input, Output, Request>> {
    const record = Object.freeze({
      id: this.id,
      input: this.input,
      sequence: this.history.length,
      ...state,
    }) as RunSnapshot<Input, Output, Request>;
    await this.sink.append(record);
    const previous = this.history[this.history.length - 1];
    this.history.push(record);
    for (const listener of this.listeners) listener(record, previous);
    return record;
  }
}
