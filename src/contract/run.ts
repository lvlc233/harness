export type RunRequest<Request> = Readonly<{ id: number; value: Request }>;

export type RunState<Output, Request> =
  | { status: "created" | "running" }
  | { status: "waiting"; request: RunRequest<Request> }
  | { status: "cancelling" | "cancelled"; reason: unknown }
  | { status: "completed"; output: Output }
  | { status: "failed"; error: unknown };

export type RunSnapshot<Input, Output, Request> = Readonly<
  { id: string; input: Input; sequence: number } & RunState<Output, Request>
>;

export type RunExecution<Input, Output, Request, Response> = (
  input: Input,
  context: { signal: AbortSignal; wait(request: Request): Promise<Response> },
) => Promise<Output>;
