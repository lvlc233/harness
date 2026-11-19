/**
 * 最小 Agent 组织方式：模型与工具交替的一步循环。
 *
 * 它是策略，不是内核。它只依赖 contract 的形状，不认识 Run、不认识服务，也不改任何状态：
 * 返回的函数符合 RunExecution，所以能被 Run 驱动。
 *
 * 要换一种组织方式（并行步骤、流水线、人工等待），换的就是这个文件，内核不动。
 */

/** 一次工具调用。id 用于把结果对回调用，name 决定执行什么。 */
export type AgentToolCall = Readonly<{ id: string; name: string; input: unknown }>;

/** 模型这一步决定调用工具，至少一个。 */
export type AgentToolCalls = Readonly<{
  type: "tool-calls";
  calls: readonly [AgentToolCall, ...AgentToolCall[]];
}>;

/** 模型这一步的结论：要么给出最终输出，要么要工具。 */
export type AgentDecision<Output> =
  | Readonly<{ type: "final"; value: Output }>
  | AgentToolCalls;

/** 交给模型的对话材料。工具结果按 callId 对回调用。 */
export type AgentMessage<Input> =
  | Readonly<{ role: "user"; content: Input }>
  | Readonly<{ role: "assistant"; content: AgentToolCalls }>
  | Readonly<{ role: "tool"; callId: string; content: unknown }>;

export type AgentLoopOptions<Input, Output> = {
  /** 最多允许几次模型调用；到达上限还没给出结论就算失败，不静默返回半成品。 */
  maxSteps: number;
  /** 一次模型推理。取消由 signal 传递，不靠抛错猜。 */
  generate(messages: readonly AgentMessage<Input>[], signal: AbortSignal): Promise<AgentDecision<Output>>;
  /** 一次工具执行。取消、超时由调用方在 signal 上体现。 */
  executeTool(call: AgentToolCall, signal: AbortSignal): Promise<unknown>;
};

/**
 * 生成一个执行函数。
 *
 * 注意：这个循环目前不会用 wait 向外部要审批。需要人工批准的工具暂时没有通道，
 * 要么把 wait 透传给 executeTool，要么让执行器返回"待批准"——这是受控操作那一层要补的。
 */
export function createAgentLoop<Input, Output>({
  maxSteps,
  generate,
  executeTool,
}: AgentLoopOptions<Input, Output>) {
  if (!Number.isSafeInteger(maxSteps) || maxSteps < 1) {
    throw new RangeError("maxSteps must be a positive safe integer");
  }

  return async (input: Input, { signal }: { signal: AbortSignal }): Promise<Output> => {
    const messages: AgentMessage<Input>[] = [{ role: "user", content: input }];
    for (let step = 0; step < maxSteps; step++) {
      signal.throwIfAborted();
      const decision = await generate(messages.slice(), signal);
      signal.throwIfAborted();
      if (decision.type === "final") return decision.value;
      // 已经是最后一次模型调用，再要工具也没有下一次推理能消费结果了。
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
