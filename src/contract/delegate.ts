/**
 * 委派：一个 harness 把任务交给另一个 harness，只拿它的结论。
 *
 * 这是跨 harness 的边界：父只给任务和身份，子怎么组织材料父不需要知道。
 */
export type Delegate<Output = string> = (
  task: string,
  options: Readonly<{ parent: string; signal: AbortSignal }>,
) => Promise<Readonly<{ runId: string; output?: Output }>>;
