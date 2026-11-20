/**
 * 在工具执行入口应用许可判定。
 *
 * 这是执行侧的事：许可构成只说"允许、拒绝、先问"，这里负责按它拦住或放行。
 */
import type { PermissionPolicy } from "../constitution/permissions/permissions";

export class PermissionDeniedError extends Error {
  constructor() {
    super("Operation was not authorized");
    this.name = "PermissionDeniedError";
  }
}

/** 应用调用方的授权规则。要求审批时，只有明确批准才放行。 */
export function createPermissions<Operation>({ decide, approve }: PermissionPolicy<Operation>) {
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
