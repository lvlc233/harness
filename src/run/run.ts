import type { RunExecution, RunSnapshot, RunState } from "../contract/run";

export class Run<Input, Output, Request = unknown, Response = unknown> {
  private readonly controller = new AbortController();
  private readonly history: RunSnapshot<Input, Output, Request>[] = [];
  private pending?: { resolve(response: Response): void; reject(reason: unknown): void };

  constructor(readonly id: string, readonly input: Input) {
    this.record({ status: "created" });
  }

  get snapshot(): RunSnapshot<Input, Output, Request> {
    return this.history[this.history.length - 1];
  }

  get events(): readonly RunSnapshot<Input, Output, Request>[] {
    return this.history.slice();
  }

  async start(execute: RunExecution<Input, Output, Request, Response>) {
    if (this.snapshot.status !== "created") throw new Error("Run has already started or ended");
    this.record({ status: "running" });
    const { signal } = this.controller;
    let outcome: RunState<Output, Request>;
    try {
      const output = await execute(this.input, { signal, wait: request => this.wait(request) });
      outcome = { status: "completed", output };
    } catch (error) {
      outcome = { status: "failed", error };
    }
    if (this.pending) {
      const error = new Error("Run exited with an unanswered request");
      this.pending.reject(error);
      this.pending = undefined;
      if (outcome.status === "completed") outcome = { status: "failed", error };
    }
    return this.record(signal.aborted ? { status: "cancelled", reason: signal.reason } : outcome);
  }

  respond(id: number, response: Response): boolean {
    const state = this.snapshot;
    if (state.status !== "waiting" || state.request.id !== id || !this.pending) return false;
    const pending = this.pending;
    this.pending = undefined;
    this.record({ status: "running" });
    pending.resolve(response);
    return true;
  }

  cancel(reason: unknown = new Error("Run cancelled")): boolean {
    const { status } = this.snapshot;
    if (status !== "created" && status !== "running" && status !== "waiting") return false;
    this.record({ status: status === "created" ? "cancelled" : "cancelling", reason });
    const pending = this.pending;
    this.pending = undefined;
    this.controller.abort(reason);
    pending?.reject(reason);
    return true;
  }

  private wait(value: Request): Promise<Response> {
    this.controller.signal.throwIfAborted();
    if (this.snapshot.status !== "running") throw new Error("Run cannot open a request in its current state");
    const response = new Promise<Response>((resolve, reject) => {
      this.pending = { resolve, reject };
    });
    // An execution may exit without awaiting its request. The run closes it on exit.
    void response.catch(() => {});
    this.record({ status: "waiting", request: Object.freeze({ id: this.history.length, value }) });
    return response;
  }

  private record(state: RunState<Output, Request>): RunSnapshot<Input, Output, Request> {
    const snapshot = Object.freeze({ id: this.id, input: this.input, sequence: this.history.length, ...state });
    this.history.push(snapshot);
    return snapshot;
  }
}
