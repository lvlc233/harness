/**
 * 最小 Agent 循环：模型与工具交替，直到模型给出最终输出。
 *
 * 负责：把工具结果接回对话、控制步数。
 * 不负责：运行状态（在 kernel），也不决定工具怎么执行（在 tools）。
 */
import type { ToolCall } from "../contract/tool";

/** 模型这一步要工具；至少一个，空数组没有意义。 */
export type AgentToolCalls = Readonly<{
  type: "tool-calls";
  calls: readonly [ToolCall, ...ToolCall[]];
}>;

/** 模型这一步的结论。 */
export type AgentDecision<Output> =
  | Readonly<{ type: "final"; value: Output }>
  | AgentToolCalls;

/** 交给模型的材料。工具结果按 callId 对回调用。 */
export type AgentMessage<Input> =
  | Readonly<{ role: "user"; content: Input }>
  | Readonly<{ role: "assistant"; content: AgentToolCalls }>
  | Readonly<{ role: "tool"; callId: string; content: unknown }>;

export type AgentLoopOptions<Input, Output> = {
  /** 模型调用上限；到顶仍无结论即失败，不返回半成品。 */
  maxSteps: number;
  /** 一次模型推理。取消通过 signal 传递。 */
  generate(messages: readonly AgentMessage<Input>[], signal: AbortSignal): Promise<AgentDecision<Output>>;
  /** 执行一次工具调用；输入校验与执行位置由调用方决定。 */
  executeTool(call: ToolCall, signal: AbortSignal): Promise<unknown>;
};

/** 执行函数。只要求取消信号，可以直接交给 Run——RunExecution 多出的 wait 它不必接收。 */
export type AgentExecution<Input, Output> = (input: Input, context: { signal: AbortSignal }) => Promise<Output>;

/**
 * 生成执行函数，可直接交给 Run。
 *
 * 循环不打开等待：需要审批的工具在执行器内部拿 wait，不从循环穿过去。
 */
export function createAgentLoop<Input, Output>({
  maxSteps,
  generate,
  executeTool,
}: AgentLoopOptions<Input, Output>): AgentExecution<Input, Output> {
  if (!Number.isSafeInteger(maxSteps) || maxSteps < 1) {
    throw new RangeError("maxSteps must be a positive safe integer");
  }

  return async (input, { signal }) => {
    const messages: AgentMessage<Input>[] = [{ role: "user", content: input }];
    for (let step = 0; step < maxSteps; step++) {
      signal.throwIfAborted();
      const decision = await generate(messages.slice(), signal);
      signal.throwIfAborted();
      if (decision.type === "final") return decision.value;
      // 已经是最后一次模型调用，再要工具也没有下一次推理能消费结果。
      if (step + 1 === maxSteps) break;

      messages.push({ role: "assistant", content: decision });
      for (const call of decision.calls) {
        signal.throwIfAborted();
        const content = await executeTool(call, signal);
        signal.throwIfAborted();
        messages.push({ role: "tool", callId: call.id, content });
      }
    }
    throw new Error(`Agent loop reached its limit of ${maxSteps} model calls`);
  };
}
