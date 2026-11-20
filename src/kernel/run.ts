/**
 * Run 的状态机。
 *
 * 负责：状态迁移、等待、取消，以及把每次变化写进记录流。
 * 不负责：执行工作本身，也不保存历史——历史在记录流里。
 */
import {
  RUN_TRANSITIONS,
  type RunExecution,
  type RunRequest,
  type RunSnapshot,
  type RunState,
} from "../contract/run";

/**
 * 运行记录的写入端。必须传。
 *
 * 只管写；读历史和折叠状态是记录流那边的事。分片、批量合并、写前加锁在实现方。
 */
export type RunJournal<Input, Output, Request> = Readonly<{
  /** 写入一条状态；抛错表示没写进去。 */
  append(record: RunSnapshot<Input, Output, Request>): Promise<void>;
}>;

/** 一次运行；状态集合见 `RunState`。 */
export class Run<Input, Output, Request = unknown, Response = unknown> {
  private readonly controller = new AbortController();
  /** 当前状态；只在内存里，权威在记录流。 */
  private current?: RunSnapshot<Input, Output, Request>;
  /** 判断与写入的队列。 */
  private queue: Promise<unknown> = Promise.resolve();
  /** 等待编号 */
  private nextRequestId = 0;
  /** 当前这次等待；同一时刻最多一个。 */
  private openRequest?: {
    id: number;
    resolve(response: Response): void;
    reject(reason: unknown): void;
  };

  private constructor(
    readonly id: string,
    readonly input: Input,
    private readonly journal: RunJournal<Input, Output, Request>,
    private readonly execute: RunExecution<Input, Output, Request, Response>,
    /** 发起这次运行的运行；由调用方给，内核不解释。 */
    private readonly parent?: string,
    /** 组织这次运行的名字；由调用方给，内核不解释。 */
    private readonly organization?: string,
    /** 材料所在的作用域；由调用方给，内核不解释。 */
    private readonly scope?: string,
  ) {}

  /** 建立一次运行并写入 created。 */
  static async create<Input, Output, Request, Response>(
    id: string,
    input: Input,
    options: {
      journal: RunJournal<Input, Output, Request>;
      execute: RunExecution<Input, Output, Request, Response>;
      parent?: string;
      organization?: string;
      scope?: string;
    },
  ): Promise<Run<Input, Output, Request, Response>> {
    const run = new Run<Input, Output, Request, Response>(
      id, input, options.journal, options.execute, options.parent, options.organization, options.scope,
    );
    await run.transition({ status: "created" });
    return run;
  }

  /** 当前状态。 */
  get snapshot(): RunSnapshot<Input, Output, Request> {
    return this.current!;
  }

  /**
   * 开始执行。
   *
   * 只能调用一次；返回终态。执行函数正常返回即 completed，抛错即 failed。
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
    // 收尾也进队列：执行方可能没等响应就退出，那时请求还挂在队列里。
    return this.enqueue(async () => {
      if (this.openRequest) {
        const error = new Error("Run exited with an unanswered request");
        this.openRequest.reject(error);
        this.openRequest = undefined;
        if (outcome.status === "completed") outcome = { status: "failed", error };
      }
      return this.write(signal.aborted ? { status: "cancelled", reason: signal.reason } : outcome);
    });
  }

  /** 交回等待的响应。id 不匹配、或等待已被别的调用解除时返回 false。 */
  respond(id: number, response: Response): Promise<boolean> {
    return this.enqueue(async () => {
      const state = this.snapshot;
      if (state.status !== "waiting" || state.request.id !== id || !this.openRequest) return false;
      const openRequest = this.openRequest;
      // 先记 running 再放行，读记录的人才看得到等待已解除。
      await this.write({ status: "running" });
      this.openRequest = undefined;
      openRequest.resolve(response);
      return true;
    });
  }

  /** 请求取消。未开始时直接结束为 cancelled，其余只记 cancelling。 */
  cancel(reason: unknown = new Error("Run cancelled")): Promise<boolean> {
    return this.enqueue(async () => {
      const { status } = this.snapshot;
      if (status !== "created" && status !== "running" && status !== "waiting") return false;
      await this.write(status === "created" ? { status: "cancelled", reason } : { status: "cancelling", reason });
      const openRequest = this.openRequest;
      this.openRequest = undefined;
      this.controller.abort(reason);
      openRequest?.reject(reason);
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
        if (this.openRequest) throw new Error("Run already has an open request");
        await this.write({ status: "waiting", request });
        this.openRequest = { id: request.id, resolve: settle, reject: fail };
      });
    } catch (error) {
      fail(error);
      throw error;
    }
    return response;
  }

  /** 队列：所有判断和写入都在这里串行执行，判定与生效之间没有空档。 */
  private enqueue<T>(operation: () => Promise<T> | T): Promise<T> {
    const task = this.queue.then(operation);
    this.queue = task.catch(() => {});
    return task;
  }

  /** 状态变化：排队后直接写入。 */
  private transition(next: RunState<Output, Request>): Promise<RunSnapshot<Input, Output, Request>> {
    return this.enqueue(() => this.write(next));
  }

  /** 唯一的写状态入口：先校验这一步，再写入，再更新当前值。 */
  private async write(next: RunState<Output, Request>): Promise<RunSnapshot<Input, Output, Request>> {
    const previous = this.current;
    if (previous && !RUN_TRANSITIONS[previous.status].includes(next.status))
      throw new Error(`Run cannot go from ${previous.status} to ${next.status}`);
    const record = Object.freeze({
      id: this.id,
      input: this.input,
      sequence: previous ? previous.sequence + 1 : 0,
      ...(this.parent === undefined ? {} : { parent: this.parent }),
      ...(this.organization === undefined ? {} : { organization: this.organization }),
      ...(this.scope === undefined ? {} : { scope: this.scope }),
      ...next,
    }) as RunSnapshot<Input, Output, Request>;
    await this.journal.append(record);
    this.current = record;
    return record;
  }
}
