/**
 * 受控操作的记录。
 *
 * 一次操作写两条：开始一条、结算一条。只有开始没有结算，说明结果未确认。
 */

/** 操作的结局。ok / error 是已知的，unknown 表示没确认。 */
export type OperationOutcome = "ok" | "error" | "unknown";

/** 一次操作。没有 outcome 表示还没结算。 */
export type Operation = Readonly<{
  id: string;
  runId: string;
  kind: "model" | "tool";
  name: string;
  input: unknown;
  startedAt: number;
  outcome?: OperationOutcome;
  endedAt?: number;
}>;

/** 操作记录的写入与读取端。 */
export type OperationLog = Readonly<{
  append(operation: Operation): Promise<void>;
  load(runId: string): Promise<readonly Operation[]>;
}>;

/** 没有结算的操作：进程中断时，它们的结果就是未确认。 */
export function unsettled(operations: readonly Operation[]): readonly Operation[] {
  const open = new Map<string, Operation>();
  for (const operation of operations) {
    if (operation.outcome === undefined) open.set(operation.id, operation);
    else open.delete(operation.id);
  }
  return [...open.values()];
}
