/**
 * Agent 循环：模型与工具交替，直到模型给出最终输出。
 *
 * 负责：接回工具结果、控制步数。
 * 不负责：运行状态与落盘（在 kernel），人工审批（工具执行器只拿到 signal）。
 */

import type { ContextSelection } from "../contract/context";
import type { Message } from "../contract/message";
import type { ToolCall } from "../contract/tool";

export type { ToolCall as AgentToolCall } from "../contract/tool";

/** 对话形态里的来源词汇。它不是本体的一部分，是这一种组织方式的说法。 */
export type AgentSource = "user" | "assistant" | "tool";

/** 模型要工具，至少一个。native 原样保存协议侧的续接材料，循环不解释它。 */
export type AgentToolCalls = Readonly<{
  type: "tool-calls";
  calls: readonly [ToolCall, ...ToolCall[]];
  native?: unknown;
}>;

/** 模型这一步的结论。 */
export type AgentDecision<Output> =
  | Readonly<{ type: "final"; value: Output }>
  | AgentToolCalls;

/** 交给模型的材料：本体形状 + 对话词汇。 */
export type AgentMessage<Input> =
  | Message<"user", Input>
  | Message<"assistant", AgentToolCalls>
  | Message<"tool", Readonly<{ callId: string; content: unknown }>>;

/** 发出了、但没拿到结果的工具调用。断在哪由组织方式自己判断。 */
export function unfinishedCalls<Input>(messages: readonly AgentMessage<Input>[]): readonly ToolCall[] {
  const answered = new Set<string>();
  for (const message of messages) if (message.source === "tool") answered.add(message.payload.callId);
  const calls: ToolCall[] = [];
  for (const message of messages) {
    if (message.source !== "assistant") continue;
    for (const call of message.payload.calls) if (!answered.has(call.id)) calls.push(call);
  }
  return calls;
}

export type AgentLoopOptions<Input, Output> = {
  /** 模型调用上限；到顶仍无结论即失败，不返回半成品。 */
  maxSteps: number;
  /** 一次模型推理；取消通过 signal 传递。 */
  generate(messages: readonly AgentMessage<Input>[], signal: AbortSignal): Promise<AgentDecision<Output>>;
  /** 一次工具执行。 */
  executeTool(call: ToolCall, signal: AbortSignal): Promise<unknown>;
  /** 已经发生过的材料；有它就接着走，不再追加新的输入。 */
  history?: readonly AgentMessage<Input>[];
  /** 每多一条消息写一条。抛错就停：记录不能落后于执行。 */
  onMessage?: (message: AgentMessage<Input>) => Promise<void>;
  /** 这一步给模型看哪些材料；不传就全量按顺序给。 */
  context?: ContextSelection<AgentMessage<Input>>;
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
  history,
  onMessage,
  context,
}: AgentLoopOptions<Input, Output>) {
  if (!Number.isSafeInteger(maxSteps) || maxSteps < 1) {
    throw new RangeError("maxSteps must be a positive safe integer");
  }

  return async (input: Input | undefined, { signal }: { signal: AbortSignal }): Promise<Output> => {
    const messages: AgentMessage<Input>[] = history ? [...history] : [];
    const push = async (message: AgentMessage<Input>) => {
      messages.push(message);
      await onMessage?.(message);
    };
    // 没有输入就是续接：材料已经有了，不再追加新的一轮。
    if (input !== undefined) await push({ source: "user", payload: input });

    const seenCalls = new Set<string>();
    for (let step = 0; step < maxSteps; step++) {
      signal.throwIfAborted();
      const decision = await generate(context ? context(messages, step) : messages.slice(), signal);
      signal.throwIfAborted();
      if (decision.type === "final") return decision.value;
      // 最后一次模型调用，再要工具也没有下一次推理能消费结果。
      if (step + 1 === maxSteps) break;

      // 先校验整批调用，避免重复 ID 在发现冲突前触发部分操作。
      for (const call of decision.calls) {
        if (seenCalls.has(call.id)) throw new Error(`Duplicate tool call ID: ${call.id}`);
        seenCalls.add(call.id);
      }
      await push({ source: "assistant", payload: decision });
      for (const call of decision.calls) {
        signal.throwIfAborted();
        const content = await executeTool(call, signal);
        signal.throwIfAborted();
        await push({ source: "tool", payload: { callId: call.id, content } });
      }
    }
    throw new Error(`Agent loop reached its limit of ${maxSteps} model calls`);
  };
}
