/**
 * Run 的状态机。
 *
 * 负责：状态迁移、等待、取消，以及每条状态的落盘与发布。
 * 不负责：执行工作本身
 */
import { RUN_TRANSITIONS, type RunExecution, type RunRequest, type RunSnapshot, type RunState } from "../contract/run";

/**
 * 运行状态的写入端。必须传。
 *
 * 分片、批量合并、写前加锁都在实现方；
 */
export type RunJournal<Input, Output, Request> = Readonly<{
  /** 写入一条状态；抛错表示没写进去。 */
  append(record: RunSnapshot<Input, Output, Request>): Promise<void>;
}>;

/**
 * 运行历史的读取端。
 *
 * 在哪里读、按什么分片，由调用方决定。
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
  /** 判断与写入的队列。 */
  private chain: Promise<unknown> = Promise.resolve();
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
    private readonly journal: RunJournal<Input, Output, Request>,
    private readonly execute: RunExecution<Input, Output, Request, Response>,
  ) {}

  /** 建立一次运行并写入 created。 */
  static async create<Input, Output, Request, Response>(
    id: string,
    input: Input,
    options: {
      journal: RunJournal<Input, Output, Request>;
      execute: RunExecution<Input, Output, Request, Response>;
    },
  ): Promise<Run<Input, Output, Request, Response>> {
    const run = new Run<Input, Output, Request, Response>(id, input, options.journal, options.execute);
    await run.transition({ status: "created" });
    return run;
  }

  /** 获取最新一条状态。 */
  get snapshot(): RunSnapshot<Input, Output, Request> {
    return this.history[this.history.length - 1]!;
  }

  /** 获取状态序列的副本。 */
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
   * 开始执行。
   */
  async start(): Promise<RunSnapshot<Input, Output, Request>> {
    await this.enqueue(async () => {
      if (this.snapshot.status !== "created") throw new Error("Run has already started or ended");
      await this.write({ status: "running" });
    });
    const { signal } = this.controller;
    let outcome: RunState<Output, Request>;
    try {
      const output = await this.execute(this.input, {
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

  /** 交回等待的响应。id 不匹配、或等待已被别的调用解除时返回 false。 */
  respond(id: number, response: Response): Promise<boolean> {
    return this.enqueue(async () => {
      const state = this.snapshot;
      if (state.status !== "waiting" || state.request.id !== id || !this.pending) return false;
      const pending = this.pending;
      // 先记 running 再放行，观察者才看得到等待已解除。
      await this.write({ status: "running" });
      this.pending = undefined;
      pending.resolve(response);
      return true;
    });
  }

  /** 请求取消。未开始时直接结束为 cancelled，其余只记 cancelling。 */
  cancel(reason: unknown = new Error("Run cancelled")): Promise<boolean> {
    return this.enqueue(async () => {
      const { status } = this.snapshot;
      if (status !== "created" && status !== "running" && status !== "waiting") return false;
      await this.write(status === "created" ? { status: "cancelled", reason } : { status: "cancelling", reason });
      const pending = this.pending;
      this.pending = undefined;
      this.controller.abort(reason);
      pending?.reject(reason);
      return true;
    });
  }

  /** 打开一次等待。只在 running 时允许，且同一时刻只能有一个。 */
  private async wait(value: Request): Promise<Response> {
    this.controller.signal.throwIfAborted();
    const request: RunRequest<Request> = Object.freeze({ id: this.nextRequestId++, value });
    let settle!: (response: Response) => void;
    let fail!: (reason: unknown) => void;
    const response = new Promise<Response>((resolve, reject) => {
      settle = resolve;
      fail = reject;
    });
    // 执行方可能不 await 它就退出，Run 在结束时统一关闭。
    void response.catch(() => {});
    try {
      await this.enqueue(async () => {
        if (this.snapshot.status !== "running") throw new Error("Run cannot open a request in its current state");
        if (this.pending) throw new Error("Run already has an open request");
        await this.write({ status: "waiting", request });
        this.pending = { id: request.id, resolve: settle, reject: fail };
      });
    } catch (error) {
      fail(error);
      throw error;
    }
    return response;
  }

  /** 队列：所有状态判断和写入都在这里串行执行，判定与生效之间没有空档。 */
  private enqueue<T>(operation: () => Promise<T> | T): Promise<T> {
    const task = this.chain.then(operation);
    this.chain = task.catch(() => {});
    return task;
  }

  /** 状态变化：排队后直接写入。 */
  private transition(next: RunState<Output, Request>): Promise<RunSnapshot<Input, Output, Request>> {
    return this.enqueue(() => this.write(next));
  }

  /** 唯一的写历史入口：先校验这一步，再写入，再进内存，再通知观察者。 */
  private async write(next: RunState<Output, Request>): Promise<RunSnapshot<Input, Output, Request>> {
    const previous = this.history[this.history.length - 1];
    if (previous && !RUN_TRANSITIONS[previous.status].includes(next.status))
      throw new Error(`Run cannot go from ${previous.status} to ${next.status}`);
    const record = Object.freeze({
      id: this.id,
      input: this.input,
      sequence: this.history.length,
      ...next,
    }) as RunSnapshot<Input, Output, Request>;
    await this.journal.append(record);
    this.history.push(record);
    for (const listener of this.listeners) listener(record, previous);
    return record;
  }
}
