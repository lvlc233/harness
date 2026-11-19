/**
 * Agent 循环：模型与工具交替，直到模型给出最终输出。
 *
 * 负责：接回工具结果、控制步数。
 * 不负责：运行状态与落盘（在 kernel），人工审批（工具执行器只拿到 signal）。
 */

import type { ToolCall } from "../contract/tool";

export type { ToolCall as AgentToolCall } from "../contract/tool";

/** 模型要工具，至少一个。 */
export type AgentToolCalls = Readonly<{
  type: "tool-calls";
  calls: readonly [ToolCall, ...ToolCall[]];
}>;

/** 模型这一步的结论。 */
export type AgentDecision<Output> =
  | Readonly<{ type: "final"; value: Output }>
  | AgentToolCalls;

/** 交给模型的材料。 */
export type AgentMessage<Input> =
  | Readonly<{ role: "user"; content: Input }>
  | Readonly<{ role: "assistant"; content: AgentToolCalls }>
  | Readonly<{ role: "tool"; callId: string; content: unknown }>;

export type AgentLoopOptions<Input, Output> = {
  /** 模型调用上限；到顶仍无结论即失败，不返回半成品。 */
  maxSteps: number;
  /** 一次模型推理；取消通过 signal 传递。 */
  generate(messages: readonly AgentMessage<Input>[], signal: AbortSignal): Promise<AgentDecision<Output>>;
  /** 一次工具执行。 */
  executeTool(call: ToolCall, signal: AbortSignal): Promise<unknown>;
};

/**
 * 生成执行函数，形状符合 RunExecution。
 *
 * 需要人工确认的工具在这里没有通道：执行器只拿到 signal，拿不到 wait。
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
    const seenCalls = new Set<string>();
    for (let step = 0; step < maxSteps; step++) {
      signal.throwIfAborted();
      const decision = await generate(messages.slice(), signal);
      signal.throwIfAborted();
      if (decision.type === "final") return decision.value;
      // 最后一次模型调用，再要工具也没有下一次推理能消费结果。
      if (step + 1 === maxSteps) break;

      // 先校验整批调用，避免重复 ID 在发现冲突前触发部分操作。
      for (const call of decision.calls) {
        if (seenCalls.has(call.id)) throw new Error(`Duplicate tool call ID: ${call.id}`);
        seenCalls.add(call.id);
      }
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
