export type PermissionDecision = "allow" | "deny" | "ask";

export type PermissionOptions<Operation> = {
  decide(operation: Operation, signal: AbortSignal): PermissionDecision | Promise<PermissionDecision>;
  approve?(operation: Operation, signal: AbortSignal): boolean | Promise<boolean>;
};

export class PermissionDeniedError extends Error {
  constructor() {
    super("Operation was not authorized");
    this.name = "PermissionDeniedError";
  }
}

export function createPermissions<Operation>({ decide, approve }: PermissionOptions<Operation>) {
  return {
    async run<Result>(
      operation: Operation,
      signal: AbortSignal,
      execute: (operation: Operation, signal: AbortSignal) => Result | Promise<Result>,
    ): Promise<Result> {
      signal.throwIfAborted();
      const decision = await decide(operation, signal);
      signal.throwIfAborted();
      if (decision !== "allow") {
        const approved = decision === "ask" && approve !== undefined && await approve(operation, signal);
        signal.throwIfAborted();
        if (approved !== true) throw new PermissionDeniedError();
      }
      return execute(operation, signal);
    },
  };
}
