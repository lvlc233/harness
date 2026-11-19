/**
 * 运行仓库：创建、排队、取回。
 *
 * 负责：给运行分配 id、按并发上限排队启动、把创建与读取接到存储端口。
 * 不负责：执行工作（在 Run 绑定的执行函数里），不认识服务。
 */
import { randomUUID } from "node:crypto";
import type { RunExecution } from "../contract/run";
import { Run, type RunHistory, type RunJournal } from "./run";

export type RunStoreOptions<Input, Output, Request> = {
  journal: RunJournal<Input, Output, Request>;
  history: RunHistory<Input, Output, Request>;
  /** 同时执行的上限，默认 1。 */
  maxConcurrent?: number;
};

export class RunStore<Input, Output, Request = unknown, Response = unknown> {
  private readonly runs = new Map<string, Run<Input, Output, Request, Response>>();
  private readonly queue: string[] = [];
  private readonly executing = new Set<string>();
  private readonly tasks = new Map<string, Promise<unknown>>();
  private readonly limit: number;

  constructor(private readonly options: RunStoreOptions<Input, Output, Request>) {
    const limit = options.maxConcurrent ?? 1;
    if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("maxConcurrent must be a positive safe integer");
    this.limit = limit;
  }

  /** 建立并排队。返回的 Run 已经写入 created，可能还没开始跑。 */
  async create(
    input: Input,
    execute: RunExecution<Input, Output, Request, Response>,
  ): Promise<Run<Input, Output, Request, Response>> {
    const run = await Run.create(randomUUID(), input, { journal: this.options.journal, execute });
    this.runs.set(run.id, run);
    this.queue.push(run.id);
    this.drain();
    return run;
  }

  get(id: string) {
    return this.runs.get(id);
  }

  list() {
    return [...this.runs.values()];
  }

  /** 读回已经写入的历史；没写过的返回 undefined。 */
  history(id: string) {
    return this.options.history.load(id);
  }

  async respond(id: string, requestId: number, response: Response) {
    return (await this.runs.get(id)?.respond(requestId, response)) ?? false;
  }

  /** 排队中的运行直接取消，正在跑的走 Run 自己的取消。 */
  async cancel(id: string, reason?: unknown) {
    const run = this.runs.get(id);
    if (!run) return false;
    const queued = this.queue.indexOf(id);
    if (queued >= 0) this.queue.splice(queued, 1);
    return run.cancel(reason);
  }

  /** 等当前所有已开始的运行结束。排队中的不算。 */
  async idle() {
    while (this.tasks.size) await Promise.all([...this.tasks.values()]);
  }

  private drain() {
    while (this.executing.size < this.limit && this.queue.length) {
      const id = this.queue.shift()!;
      const run = this.runs.get(id)!;
      if (run.snapshot.status !== "created") continue;
      this.executing.add(id);
      const task = run
        .start()
        .catch(() => undefined)
        .finally(() => {
          this.executing.delete(id);
          this.tasks.delete(id);
          this.drain();
        });
      this.tasks.set(id, task);
    }
  }
}
