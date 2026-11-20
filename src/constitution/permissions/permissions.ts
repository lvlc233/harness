/**
 * 许可的构成：一个动作是允许、拒绝，还是先问过人。
 *
 * 这一层只定形状。谁来判定、怎么判定，是装配方给的策略；
 * 在哪儿应用这份判定，是执行侧的事。
 */

/** 一次判定的结果。ask 表示必须先得到明确批准。 */
export type PermissionDecision = "allow" | "deny" | "ask";

/** 调用方提供的判定与审批。两者都可以是异步的，取消通过 signal 传递。 */
export type PermissionPolicy<Operation> = {
  decide(operation: Operation, signal: AbortSignal): PermissionDecision | Promise<PermissionDecision>;
  approve?(operation: Operation, signal: AbortSignal): boolean | Promise<boolean>;
};
