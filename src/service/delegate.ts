/**
 * 把一次运行的等待、取消和产出接到一个 Delegate 上。
 *
 * 父运行取消时，子运行跟着取消；子运行的记录里会带 parent。
 */
import type { Delegate } from "../contract/delegate";
import type { HarnessResult } from "./harness";

/** 能把任务交给子 harness 的最小表面。 */
export type RunnableHarness<Output> = Readonly<{
  start(input: string, options?: { scope?: string; parent?: string }): Promise<Readonly<{
    runId: string;
    done: Promise<HarnessResult<Output>>;
  }>>;
  cancel(runId: string, reason?: unknown): Promise<boolean>;
}>;

export function delegateTo<Output>(harness: RunnableHarness<Output>): Delegate<Output> {
  return async (task, { parent, signal }) => {
    signal.throwIfAborted();
    const run = await harness.start(task, { parent });
    const stop = () => {
      void harness.cancel(run.runId);
    };
    signal.addEventListener("abort", stop, { once: true });
    try {
      const result = await run.done;
      return {
        runId: result.runId,
        ...(result.output !== undefined ? { output: result.output } : {}),
      };
    } finally {
      signal.removeEventListener("abort", stop);
    }
  };
}
