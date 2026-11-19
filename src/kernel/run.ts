/**
 * Run 的状态机。
 *
 * 负责：状态迁移、等待、取消，以及每次变化和每个受控操作的记录。
 * 不负责：执行工作本身
 */
import type { Operation } from "../contract/operation";
import {
  RUN_TRANSITIONS,
  type RunExecution,
  type RunRecord,
  type RunRequest,
  type RunSnapshot,
  type RunState,
} from "../contract/run";

/**
 * 运行记录的写入与读取端。必须传。
 *
 * 状态和操作都写到这里，顺序由 Run 决定；分片、批量合并、写前加锁在实现方。
 */
export type RunRecorder<Input, Output, Request> = Readonly<{
  /** 写入一条记录；抛错表示没写进去。 */
  append(runId: string, record: RunRecord<Input, Output, Request>): Promise<void>;
  /** 读回一次运行的全部记录。 */
  load(runId: string): Promise<readonly RunRecord<Input, Output, Request>[]>;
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
    private readonly recorder: RunRecorder<Input, Output, Request>,
    private readonly execute: RunExecution<Input, Output, Request, Response>,
  ) {}

  /** 建立一次运行并写入 created。 */
  static async create<Input, Output, Request, Response>(
    id: string,
    input: Input,
    options: {
      recorder: RunRecorder<Input, Output, Request>;
      execute: RunExecution<Input, Output, Request, Response>;
    },
  ): Promise<Run<Input, Output, Request, Response>> {
    const run = new Run<Input, Output, Request, Response>(id, input, options.recorder, options.execute);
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
   * 只能调用一次；返回终态记录。执行函数正常返回即 completed，抛错即 failed。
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
        runId: this.id,
        signal,
        wait: request => this.wait(request),
        recordOperation: operation => this.recordOperation(operation),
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
      // 先记 running 再放行，观察者才看得到等待已解除。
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

  /** 记录一次受控操作。和状态走同一条队列，写入顺序就是发生顺序。 */
  private recordOperation(operation: Operation): Promise<void> {
    return this.enqueue(() => this.recorder.append(this.id, { kind: "operation", operation }));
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

  /** 唯一的写状态入口：先校验这一步，再写入，再进内存，再通知观察者。 */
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
    await this.recorder.append(this.id, { kind: "state", state: record });
    this.history.push(record);
    for (const listener of this.listeners) listener(record, previous);
    return record;
  }
}
