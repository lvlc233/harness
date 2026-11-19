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

/** 在执行入口应用调用方的授权规则。要求审批时，只有明确批准才放行。 */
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
        // 等待审批期间可能已取消，批准到达后要再次确认执行仍有效。
        signal.throwIfAborted();
        if (approved !== true) throw new PermissionDeniedError();
      }
      return execute(operation, signal);
    },
  };
}
