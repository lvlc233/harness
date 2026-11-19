/**
 * Run 的状态机。
 *
 * 负责：状态迁移、等待、取消，以及每条状态的落盘与发布。
 * 不负责：执行工作本身
 */
import type { RunExecution, RunRequest, RunSnapshot, RunState } from "../contract/run";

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

type RunStatus = RunState<unknown, unknown>["status"];

/**
 * 状态机：每个状态允许到的下一状态。
 *
 * `waiting` 能直接到 completed/failed，是因为执行方可能不等响应就退出；
 * 那时 Run 在结束时统一关闭请求，把这次执行判为未完成。
 */
const ALLOWED: Record<RunStatus, readonly RunStatus[]> = {
  created: ["running", "cancelled"],
  running: ["waiting", "cancelling", "completed", "failed"],
  waiting: ["running", "cancelling", "completed", "failed"],
  cancelling: ["cancelled"],
  cancelled: [],
  completed: [],
  failed: [],
};

/** 一次运行；状态集合见 `RunState`。 */
export class Run<Input, Output, Request = unknown, Response = unknown> {
  private readonly controller = new AbortController();
  private readonly history: RunSnapshot<Input, Output, Request>[] = [];
  private readonly listeners = new Set<RunListener<Input, Output, Request>>();
  /** 状态变化的写入队列。 */
  private chain: Promise<unknown> = Promise.resolve();
  /** 等待编号 */
  private nextRequestId = 0;
  
  private pending?: {
    id: number;
    resolve(response: Response): void;
    reject(reason: unknown): void;
  };
  /** 正在写"等待已解除"，防止连点两次批准写出两条 running。 */
  private answering = false;

  private constructor(
    readonly id: string,
    readonly input: Input,
    private readonly journal: RunJournal<Input, Output, Request>,
    private readonly execute: RunExecution<Input, Output, Request, Response>,
  ) {}

  /** 建立一次运行并写入 created。执行函数和输入一起定下来，之后不再更换。 */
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
   *
   * 执行函数返回即 completed，抛错即 failed；abort 之后收敛为 cancelled。
   */
  async start(): Promise<RunSnapshot<Input, Output, Request>> {
    if (this.snapshot.status !== "created") throw new Error("Run has already started or ended");
    await this.transition({ status: "running" });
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

  /** 交回等待的响应。id 不匹配返回 false，迟到的响应不会解除当前等待。 */
  async respond(id: number, response: Response): Promise<boolean> {
    const state = this.snapshot;
    if (state.status !== "waiting" || state.request.id !== id || !this.pending || this.answering) return false;
    this.answering = true;
    const pending = this.pending;
    try {
      // 先记 running 再放行，观察者才看得到等待已解除。
      await this.transition({ status: "running" });
    } finally {
      this.answering = false;
    }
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

  /** 打开一次等待。只在 running 时允许，且同一时刻只能有一个。 */
  private async wait(value: Request): Promise<Response> {
    this.controller.signal.throwIfAborted();
    if (this.snapshot.status !== "running") throw new Error("Run cannot open a request in its current state");
    if (this.pending) throw new Error("Run already has an open request");
    const request: RunRequest<Request> = Object.freeze({ id: this.nextRequestId++, value });
    const response = new Promise<Response>((resolve, reject) => {
      this.pending = { id: request.id, resolve, reject };
    });
    // 执行方可能不 await 它就退出，Run 在结束时统一关闭。
    void response.catch(() => {});
    await this.transition({ status: "waiting", request });
    return response;
  }

  /** 状态变化排队执行：先按表校验这一步，再分配序号写入。 */
  private transition(next: RunState<Output, Request>): Promise<RunSnapshot<Input, Output, Request>> {
    const task = this.chain.then(() => {
      const from = this.history[this.history.length - 1]?.status;
      if (from !== undefined && !ALLOWED[from].includes(next.status))
        throw new Error(`Run cannot go from ${from} to ${next.status}`);
      return this.write(next);
    });
    this.chain = task.catch(() => {});
    return task;
  }

  /** 唯一的写历史入口：先写入，再进内存，再通知观察者。 */
  private async write(next: RunState<Output, Request>): Promise<RunSnapshot<Input, Output, Request>> {
    const previous = this.history[this.history.length - 1];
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
